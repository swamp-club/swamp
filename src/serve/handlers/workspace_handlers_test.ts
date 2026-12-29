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

import { assert, assertEquals } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import { join } from "@std/path";
import type { Action } from "../../domain/access/action.ts";
import type { ResourceKind } from "../../domain/access/resource_selector.ts";
import type { Principal } from "../../domain/access/principal.ts";
import { GrantBasedAccessDecisionService } from "../../domain/access/grant_based_access_decision_service.ts";
import { PolicySnapshot } from "../../domain/access/policy_snapshot.ts";
import {
  createConditionEvaluator,
  type PolicySnapshotLoader,
} from "../../domain/access/policy_snapshot_loader.ts";
import type { SignInCodeStore } from "../../domain/access/sign_in_code.ts";
import type { ServeAuthConfig } from "../../domain/access/serve_auth_config.ts";
import { HostedWorkspace } from "../../domain/serve/hosted_workspace.ts";
import { HostedWorkspaceFileRepository } from "../../infrastructure/persistence/hosted_workspace_file_repository.ts";
import type {
  HostedWorkspaceProvisionSpec,
  HostedWorkspaceRootAccess,
} from "../../libswamp/hosted_workspace/deps.ts";
import type { AuditEvent } from "../../domain/serve_audit/audit_event.ts";
import {
  hostRootWorkspaces,
  hostWorkspacePlacement,
} from "../host_root_workspaces.ts";
import { hostWorkspaceStore } from "../host/workspace_registration.ts";
import {
  type ConnectionContext,
  setConnectionClient,
  setConnectionDelegation,
  setConnectionTokenExpiresAt,
} from "./shared.ts";
import {
  handleWorkspaceChange,
  handleWorkspaceCreate,
  handleWorkspaceGet,
  handleWorkspaceList,
  handleWorkspaceLog,
  handleWorkspaceSignIn,
  MAX_LOG_FOLLOWS_PER_CONNECTION,
  NOT_A_HOST_ROOT_CODE,
  TOO_MANY_SIGN_IN_CODES_CODE,
} from "./workspace_handlers.ts";

const NONE_ACCESS: HostedWorkspaceRootAccess = {
  mode: "none",
  oauthProvider: null,
  allowedUsers: [],
  allowedCollectives: [],
  nameCache: {},
};

function createMockSocket(): WebSocket & { sent: string[] } {
  const sent: string[] = [];
  return {
    readyState: WebSocket.OPEN,
    send(data: string) {
      sent.push(data);
    },
    sent,
  } as unknown as WebSocket & { sent: string[] };
}

interface Frame {
  type: string;
  payload?: { data: Record<string, unknown> };
  error?: { code: string; message: string };
}

function frames(socket: { sent: string[] }): Frame[] {
  return socket.sent.map((s) => JSON.parse(s) as Frame);
}

function authConfig(mode: ServeAuthConfig["mode"]): ServeAuthConfig {
  return {
    mode,
    admins: [],
    allowedCollectives: [],
    allowedUsers: [],
    oauthProvider: "",
    groupsField: "",
    restrictedModelTypes: [],
    restrictedCommands: [],
    approveRequiresExplicitGrant: false,
    signalRequiresExplicitGrant: false,
    tagRequiresExplicitGrant: false,
    stepsRequireExplicitGrant: false,
  };
}

interface Folder extends AsyncDisposable {
  readonly dir: string;
  readonly signInCodes: SignInCodeStore;
  readonly specs: HostedWorkspaceProvisionSpec[];
  ctx(mode?: ServeAuthConfig["mode"]): ConnectionContext;
}

async function folder(
  options: { console?: boolean } = {},
): Promise<Folder> {
  const root = await Deno.makeTempDir({ prefix: "swamp-workspace-handlers-" });
  const dir = join(root, "state");
  const specs: HostedWorkspaceProvisionSpec[] = [];
  const host = hostRootWorkspaces(
    { dir, address: "https://host.example", console: options.console },
    {},
    () => NONE_ACCESS,
    () =>
      hostWorkspaceStore({
        dataDir: join(root, "data"),
        configDir: join(root, "config"),
      }),
    () =>
      hostWorkspacePlacement({
        dataDir: join(root, "data"),
        configDir: join(root, "config"),
      }),
  )!;
  const hostedWorkspaces = {
    ...host,
    services: {
      ...host.services,
      provisioner: {
        async provision(target: string, spec: HostedWorkspaceProvisionSpec) {
          specs.push(spec);
          await Deno.writeTextFile(
            join(target, ".swamp.yaml"),
            `repoId: ${crypto.randomUUID()}\n`,
          );
        },
      },
    },
  };
  return {
    dir,
    specs,
    signInCodes: host.signInCodes,
    ctx: (mode = "none") =>
      ({
        repoContext: { markDirty: () => {} },
        authConfig: authConfig(mode),
        hostedWorkspaces,
      }) as unknown as ConnectionContext,
    async [Symbol.asyncDispose]() {
      if (Deno.build.os === "windows") {
        await Deno.remove(root, { recursive: true }).catch(() => {});
      } else {
        await Deno.remove(root, { recursive: true });
      }
    },
  };
}

Deno.test("handleWorkspaceCreate: in none mode the creator is anonymous and the new workspace names no admin", async () => {
  await using f = await folder();
  const socket = createMockSocket();
  await handleWorkspaceCreate(
    socket,
    f.ctx(),
    "r1",
    { name: "edge-dns" },
    null,
  );
  assertEquals(frames(socket)[0].payload?.data.wanted, "suspended");
  const stored = await new HostedWorkspaceFileRepository(f.dir).findByName(
    "edge-dns",
  );
  assertEquals(
    stored.kind === "found" ? stored.workspace.creator : stored.kind,
    "anonymous",
  );
  assertEquals(f.specs.map((s) => s.admin), [null]);
});

Deno.test("handleWorkspaceGet: the services' own codes reach the caller, from get, change and create alike", async () => {
  await using f = await folder();
  const cases: [string, (socket: WebSocket) => Promise<void>, string][] = [
    [
      "get of an unknown workspace",
      (s) => handleWorkspaceGet(s, f.ctx(), "r", { name: "nope" }, null),
      "not_found",
    ],
    [
      "resume of an unknown workspace",
      (s) =>
        handleWorkspaceChange(
          "workspace.resume",
          s,
          f.ctx(),
          "r",
          { name: "nope" },
          null,
        ),
      "not_found",
    ],
    [
      "create with an invalid name",
      (s) => handleWorkspaceCreate(s, f.ctx(), "r", { name: "Bad_Name" }, null),
      "user_error",
    ],
  ];
  for (const [label, run, code] of cases) {
    const socket = createMockSocket();
    await run(socket);
    assertEquals(frames(socket)[0].error?.code, code, label);
  }
});

Deno.test("handleWorkspaceGet: authorization is decided before whether this serve is a host's root, and list needs none", async () => {
  await using f = await folder();
  const ctx = { ...f.ctx("token"), hostedWorkspaces: undefined };
  const admin = createMockSocket();
  await handleWorkspaceGet(
    admin,
    ctx,
    "r",
    { name: "edge-dns" },
    { kind: "user", id: "alice" },
  );
  // token mode with no policy loaded refuses every decision
  assertEquals(frames(admin)[0].error?.code, "access_not_configured");
  const listing = createMockSocket();
  await handleWorkspaceList(listing, ctx, "r", { kind: "user", id: "alice" });
  assertEquals(frames(listing)[0].error?.code, NOT_A_HOST_ROOT_CODE);
});

Deno.test("handleWorkspaceList: a direct client lists every workspace, and an integration, a delegation or a malformed client only what its ceiling can get", async () => {
  await using f = await folder();
  await handleWorkspaceCreate(
    createMockSocket(),
    f.ctx(),
    "r0",
    { name: "edge-dns" },
    null,
  );
  const bob = { kind: "user", id: "bob" } as const;
  // token mode with no policy loaded refuses every decision, so a ceilinged caller sees none
  const cases: [string, (socket: WebSocket) => void, string[]][] = [
    ["direct:cli", (s) => setConnectionClient(s, "direct:cli"), ["edge-dns"]],
    [
      "direct:dashboard",
      (s) => setConnectionClient(s, "direct:dashboard"),
      ["edge-dns"],
    ],
    [
      "direct:token",
      (s) => setConnectionClient(s, "direct:token"),
      ["edge-dns"],
    ],
    ["integration:ops", (s) => setConnectionClient(s, "integration:ops"), []],
    // a delegation holds a caller to its ceiling even when its client is direct
    [
      "direct:cli under a delegation",
      (s) => {
        setConnectionClient(s, "direct:cli");
        setConnectionDelegation(s, "delegation-1");
      },
      [],
    ],
    ["a malformed client", (s) => setConnectionClient(s, "not-a-client"), []],
  ];
  for (const [label, bind, names] of cases) {
    const socket = createMockSocket();
    bind(socket);
    await handleWorkspaceList(socket, f.ctx("token"), "r", bob);
    const listed = frames(socket)[0].payload?.data.workspaces as
      | { name: string }[]
      | undefined;
    assertEquals(listed?.map((w) => w.name), names, label);
  }
});

function grantedCtx(
  base: ConnectionContext,
  actions: Action[],
  kind: ResourceKind = "workspace",
): ConnectionContext {
  return {
    ...base,
    policySnapshotLoader: {
      decisionService: new GrantBasedAccessDecisionService(
        new PolicySnapshot(
          [{
            id: crypto.randomUUID(),
            subject: { kind: "user", name: "alice" },
            effect: "allow",
            actions,
            resource: { kind, pattern: "data-*" },
            state: "active",
            source: "method",
            createdBy: { kind: "user", id: "admin" },
            createdAt: "2026-01-01T00:00:00Z",
          }],
          [],
          createConditionEvaluator(),
        ),
      ),
    } as unknown as PolicySnapshotLoader,
  };
}

Deno.test("handleWorkspaceGet: each request needs its own action on workspace:<name>, and nothing else stands in", async () => {
  await using f = await folder();
  const alice = { kind: "user" as const, id: "alice" };
  const cases: {
    need: Action;
    run: (socket: WebSocket, ctx: ConnectionContext) => Promise<void>;
  }[] = [
    {
      need: "write",
      run: (socket, ctx) =>
        handleWorkspaceCreate(socket, ctx, "r", { name: "data-x" }, alice),
    },
    {
      need: "read",
      run: (socket, ctx) =>
        handleWorkspaceGet(socket, ctx, "r", { name: "data-y" }, alice),
    },
    {
      need: "admin",
      run: (socket, ctx) =>
        handleWorkspaceChange(
          "workspace.suspend",
          socket,
          ctx,
          "r",
          { name: "data-y" },
          alice,
        ),
    },
  ];
  for (const { need, run } of cases) {
    const others = (["read", "write", "admin"] as const).filter((a) =>
      a !== need
    );
    const refused = createMockSocket();
    await run(refused, grantedCtx(f.ctx("oauth"), [...others]));
    assertEquals(frames(refused)[0].error?.code, "unauthorized", need);
    const admitted = createMockSocket();
    await run(admitted, grantedCtx(f.ctx("oauth"), [need]));
    assertEquals(
      frames(admitted)[0].error?.code === "unauthorized",
      false,
      `${need}: ${admitted.sent[0]}`,
    );
  }
});

Deno.test("handleWorkspaceGet: on a console root, an oauth creator comes with the username the root resolved for it, if any", async () => {
  await using f = await folder({ console: true });
  const alice = { kind: "user" as const, id: "alice" };
  await handleWorkspaceCreate(
    createMockSocket(),
    f.ctx(),
    "r0",
    { name: "data-y" },
    null,
  );
  const repository = new HostedWorkspaceFileRepository(f.dir);
  const created = await repository.findByName("data-y");
  if (created.kind !== "found") throw new Error(created.kind);
  await repository.save(HostedWorkspace.fromRecord({
    ...created.workspace.toRecord(),
    creator: "user:0f9c-sub",
  }));
  const get = async (names: Record<string, string>) => {
    const socket = createMockSocket();
    await handleWorkspaceGet(
      socket,
      { ...grantedCtx(f.ctx("oauth"), ["read"]), resolvedUserNames: names },
      "r",
      { name: "data-y" },
      alice,
    );
    return frames(socket)[0].payload?.data;
  };
  const named = await get({ "0f9c-sub": "alice" });
  assertEquals([named?.creator, named?.creatorName], [
    "user:0f9c-sub",
    "alice",
  ]);
  const unnamed = await get({});
  assertEquals([unnamed?.creator, unnamed?.creatorName], [
    "user:0f9c-sub",
    null,
  ]);
});

Deno.test("handleWorkspaceGet: a root that is not a console sends neither creator nor creatorName", async () => {
  await using f = await folder();
  await handleWorkspaceCreate(
    createMockSocket(),
    f.ctx(),
    "r0",
    { name: "edge-dns" },
    null,
  );
  const socket = createMockSocket();
  await handleWorkspaceGet(socket, f.ctx(), "r", { name: "edge-dns" }, null);
  const data = frames(socket)[0].payload?.data ?? {};
  assertEquals(["creator" in data, "creatorName" in data], [false, false]);
});

Deno.test("handleWorkspaceSignIn: a caller past their cap of unused codes is told so, and nothing more is issued", async () => {
  await using f = await folder();
  await handleWorkspaceCreate(
    createMockSocket(),
    f.ctx(),
    "r0",
    { name: "edge-dns" },
    null,
  );
  const alice = { kind: "user", id: "alice" } as const;
  const sent: Frame[] = [];
  for (let i = 0; i < 21; i++) {
    const socket = createMockSocket();
    setConnectionTokenExpiresAt(socket, "2099-01-01T00:00:00.000Z");
    await handleWorkspaceSignIn(
      socket,
      f.ctx("token"),
      `r${i + 1}`,
      { name: "edge-dns" },
      alice,
    );
    sent.push(...frames(socket));
  }
  assertEquals(
    sent.filter((frame) => frame.type === "workspace.sign-in").length,
    20,
  );
  assertEquals(sent.at(-1)?.error?.code, TOO_MANY_SIGN_IN_CODES_CODE);
  assertEquals(f.signInCodes.size, 20);
});

Deno.test("handleWorkspaceList: on a console root each workspace says what the caller may change, from admin alone, and may approve, from admin and read, and a root that is not a console says nothing", async () => {
  await using f = await folder({ console: true });
  for (const name of ["data-y", "other"]) {
    await handleWorkspaceCreate(
      createMockSocket(),
      f.ctx(),
      "r0",
      { name },
      null,
    );
  }
  const allowedOf = async (
    ctx: ConnectionContext,
    principal: Principal | null,
  ) => {
    const socket = createMockSocket();
    await handleWorkspaceList(socket, ctx, "r", principal);
    const listed = frames(socket)[0].payload?.data.workspaces as
      | { name: string; allowed?: unknown }[]
      | undefined;
    return Object.fromEntries((listed ?? []).map((w) => [w.name, w.allowed]));
  };
  const all = { suspend: true, resume: true, delete: true, approve: false };
  const none = { suspend: false, resume: false, delete: false, approve: false };
  const anyone = { ...all, approve: true };
  assertEquals(await allowedOf(f.ctx(), null), {
    "data-y": anyone,
    other: anyone,
  });
  // admin on data-* with no read: list needs none, and only an approval's code, which get gives, needs both
  assertEquals(
    await allowedOf(grantedCtx(f.ctx("oauth"), ["admin"]), {
      kind: "user",
      id: "alice",
    }),
    { "data-y": all, other: none },
  );

  await using plain = await folder();
  await handleWorkspaceCreate(createMockSocket(), plain.ctx(), "r0", {
    name: "data-y",
  }, null);
  assertEquals(await allowedOf(plain.ctx(), null), { "data-y": undefined });
});

function accessGrantCtx(
  base: ConnectionContext,
  grants: { actions: Action[]; pattern: string }[],
): ConnectionContext {
  return {
    ...base,
    policySnapshotLoader: {
      decisionService: new GrantBasedAccessDecisionService(
        new PolicySnapshot(
          grants.map(({ actions, pattern }) => ({
            id: crypto.randomUUID(),
            subject: { kind: "user", name: "alice" },
            effect: "allow",
            actions,
            resource: { kind: "access", pattern },
            state: "active",
            source: "method",
            createdBy: { kind: "user", id: "admin" },
            createdAt: "2026-01-01T00:00:00Z",
          })),
          [],
          createConditionEvaluator(),
        ),
      ),
    } as unknown as PolicySnapshotLoader,
  };
}

Deno.test("handleWorkspaceList: on a console root it says which console views the caller may open, from the checks audit.query and access.grant.list make", async () => {
  await using f = await folder({ console: true });
  const alice = { kind: "user", id: "alice" } as const;
  const viewsOf = async (
    ctx: ConnectionContext,
    principal: Principal | null,
    bind: (socket: WebSocket) => void = () => {},
  ) => {
    const socket = createMockSocket();
    bind(socket);
    await handleWorkspaceList(socket, ctx, "r", principal);
    return frames(socket)[0].payload?.data.consoleViews;
  };

  assertEquals(await viewsOf(f.ctx(), null), { activity: true, access: true });
  assertEquals(
    await viewsOf(
      accessGrantCtx(f.ctx("oauth"), [{
        actions: ["admin"],
        pattern: "audit",
      }]),
      alice,
    ),
    { activity: true, access: false },
  );
  assertEquals(
    await viewsOf(
      accessGrantCtx(f.ctx("oauth"), [{ actions: ["read"], pattern: "grant" }]),
      alice,
    ),
    { activity: false, access: true },
  );
  // read on access:audit is not the admin audit.query needs
  assertEquals(
    await viewsOf(
      accessGrantCtx(f.ctx("oauth"), [{ actions: ["read"], pattern: "audit" }]),
      alice,
    ),
    { activity: false, access: false },
  );
  assertEquals(
    await viewsOf(accessGrantCtx(f.ctx("oauth"), []), alice),
    { activity: false, access: false },
  );
  // an integration client is held to its ceiling, as its requests would be
  assertEquals(
    await viewsOf(
      accessGrantCtx(f.ctx("oauth"), [{
        actions: ["admin", "read"],
        pattern: "*",
      }]),
      alice,
      (s) => setConnectionClient(s, "integration:ops"),
    ),
    { activity: false, access: false },
  );
});

Deno.test("handleWorkspaceList: a root that is not a console sends no console views", async () => {
  await using f = await folder();
  const socket = createMockSocket();
  await handleWorkspaceList(socket, f.ctx(), "r", null);
  const data = frames(socket)[0].payload?.data;
  assertEquals(data?.workspaces, []);
  assertEquals("consoleViews" in (data ?? {}), false);
});

const logLine = (message: string) =>
  `${
    JSON.stringify({
      time: "2026-12-01T10:00:00.000Z",
      source: "record",
      level: "info",
      message,
    })
  }\n`;

/** a console root with data-y created, its log owned by its folder */
async function loggedWorkspace(f: Folder): Promise<{
  log: string;
  owner: string;
  folder: string;
}> {
  await handleWorkspaceCreate(
    createMockSocket(),
    f.ctx(),
    "r0",
    { name: "data-y" },
    null,
  );
  // the roster names a folder by its real path
  const created = await new HostedWorkspaceFileRepository(f.dir).findByName(
    "data-y",
  );
  assert(created.kind === "found" && created.workspace.folder !== null);
  const folder = await Deno.realPath(created.workspace.folder);
  const logs = join(f.dir, "logs", "workspaces");
  await Deno.mkdir(logs, { recursive: true });
  const log = join(logs, "data-y.log");
  const owner = join(logs, "data-y.owner");
  await Deno.writeTextFile(owner, folder);
  await Deno.writeTextFile(log, logLine("one") + logLine("two"));
  return { log, owner, folder };
}

function auditedCtx(
  base: ConnectionContext,
  events: AuditEvent[],
): ConnectionContext {
  // the handlers read emit alone
  return {
    ...base,
    auditEmitter: { emit: (e: AuditEvent) => events.push(e) },
  } as unknown as ConnectionContext;
}

const ALICE: Principal = { kind: "user", id: "alice" };

Deno.test("handleWorkspaceLog: only a console root answers, and only for read on workspace-log:<name>, which no workspace grant stands in for", async () => {
  await using plain = await folder();
  const socket = createMockSocket();
  const signal = new AbortController().signal;
  await handleWorkspaceLog(
    socket,
    plain.ctx(),
    "r",
    { name: "data-y" },
    null,
    signal,
  );
  assertEquals(frames(socket)[0].error?.code, NOT_A_HOST_ROOT_CODE);

  await using f = await folder({ console: true });
  await loggedWorkspace(f);
  const others: [Action[], ResourceKind][] = [
    [["read", "write", "admin"], "workspace"],
    [["write", "admin"], "workspace-log"],
    [[], "workspace-log"],
  ];
  for (const [actions, kind] of others) {
    const refused = createMockSocket();
    await handleWorkspaceLog(
      refused,
      grantedCtx(f.ctx("oauth"), actions, kind),
      "r",
      { name: "data-y" },
      ALICE,
      signal,
    );
    assertEquals(frames(refused)[0].error?.code, "unauthorized");
  }
  const admitted = createMockSocket();
  await handleWorkspaceLog(
    admitted,
    grantedCtx(f.ctx("oauth"), ["read"], "workspace-log"),
    "r",
    { name: "data-y", lines: 1 },
    ALICE,
    signal,
  );
  assertEquals(frames(admitted)[0], {
    type: "workspace.log",
    id: "r",
    payload: {
      data: {
        name: "data-y",
        lines: [{
          time: "2026-12-01T10:00:00.000Z",
          source: "record",
          level: "info",
          message: "two",
        }],
        skipped: 0,
        truncated: false,
        following: false,
      },
    },
  } as unknown as Frame);
});

Deno.test("handleWorkspaceLog: a follow sends the lines written after the tail and ends silently on cancel", async () => {
  await using f = await folder({ console: true });
  const { log } = await loggedWorkspace(f);
  const socket = createMockSocket();
  const controller = new AbortController();
  const follow = await handleWorkspaceLog(
    socket,
    f.ctx(),
    "r",
    { name: "data-y", follow: true },
    null,
    controller.signal,
    { pollMs: 5 },
  );
  assert(follow !== undefined);
  const running = follow.run();
  await Deno.writeTextFile(log, logLine("three"), { append: true });
  await waitFor(() => socket.sent.length >= 2, "the new line is sent");
  const sent = frames(socket);
  assertEquals(
    (sent[1].payload?.data.lines as { message: string }[]).map((l) =>
      l.message
    ),
    ["three"],
  );
  assertEquals(sent[1].payload?.data.following, true);
  controller.abort();
  await running;
  assertEquals(
    frames(socket).every((frame) => frame.error === undefined),
    true,
  );
});

Deno.test("handleWorkspaceLog: a connection holds a bounded number of follows, and a cancelled one frees its place", async () => {
  await using f = await folder({ console: true });
  await loggedWorkspace(f);
  const socket = createMockSocket();
  const controllers: AbortController[] = [];
  const running: Promise<void>[] = [];
  for (let i = 0; i < MAX_LOG_FOLLOWS_PER_CONNECTION; i++) {
    const controller = new AbortController();
    controllers.push(controller);
    const follow = await handleWorkspaceLog(
      socket,
      f.ctx(),
      `r${i}`,
      { name: "data-y", follow: true },
      null,
      controller.signal,
      { pollMs: 5 },
    );
    assert(follow !== undefined);
    running.push(follow.run());
  }
  const otherConnection = createMockSocket();
  const extra = new AbortController();
  // another connection has places of its own
  assert(
    await handleWorkspaceLog(
      otherConnection,
      f.ctx(),
      "x",
      { name: "data-y", follow: true },
      null,
      extra.signal,
      { pollMs: 5 },
    ) !== undefined,
  );
  extra.abort();
  const over = await handleWorkspaceLog(
    socket,
    f.ctx(),
    "over",
    { name: "data-y", follow: true },
    null,
    new AbortController().signal,
  );
  assertEquals(over, undefined);
  assertEquals(frames(socket).at(-1)?.error?.code, "log_follow_limit");
  controllers[0].abort();
  await running[0];
  const again = new AbortController();
  const next = await handleWorkspaceLog(
    socket,
    f.ctx(),
    "again",
    { name: "data-y", follow: true },
    null,
    again.signal,
    { pollMs: 5 },
  );
  assert(next !== undefined);
  again.abort();
  for (const c of controllers) c.abort();
  await Promise.all([...running, next.run()]);
});

Deno.test("handleWorkspaceLog: a follow re-decides access each poll without auditing it, and ends with one audited denial once revoked", async () => {
  await using f = await folder({ console: true });
  const { log } = await loggedWorkspace(f);
  const events: AuditEvent[] = [];
  const ctx = auditedCtx(
    grantedCtx(f.ctx("oauth"), ["read"], "workspace-log"),
    events,
  );
  const socket = createMockSocket();
  const follow = await handleWorkspaceLog(
    socket,
    ctx,
    "r",
    { name: "data-y", follow: true },
    ALICE,
    new AbortController().signal,
    { pollMs: 5 },
  );
  assert(follow !== undefined);
  const running = follow.run();
  await Deno.writeTextFile(log, logLine("three"), { append: true });
  await waitFor(() => socket.sent.length >= 2, "a line is sent while allowed");
  assertEquals(events, []);
  (ctx as { policySnapshotLoader: unknown }).policySnapshotLoader =
    grantedCtx(f.ctx("oauth"), ["admin"]).policySnapshotLoader;
  await running;
  const last = frames(socket).at(-1) as Frame & {
    error?: { details?: { reason?: string } };
  };
  assertEquals(last.error?.code, "log_follow_ended");
  assertEquals(last.error?.details?.reason, "access");
  assertEquals(events.map((e) => e.outcome), ["denied"]);
});

Deno.test("handleWorkspaceLog: a follow ends when the workspace is deleted, its name passes to another folder, its sign-in expires or the caller lags", async () => {
  const cases: {
    reason: string;
    act: (
      f: Folder,
      files: { owner: string },
      socket: WebSocket & { bufferedAmount: number },
    ) => Promise<void>;
  }[] = [
    {
      reason: "deleted",
      act: async (f) => {
        await handleWorkspaceChange(
          "workspace.delete",
          createMockSocket(),
          f.ctx(),
          "d",
          { name: "data-y" },
          null,
        );
      },
    },
    {
      reason: "owner_changed",
      act: (_f, { owner }) => Deno.writeTextFile(owner, "/srv/another-repo"),
    },
    {
      reason: "session_ended",
      act: (_f, _files, socket) => {
        setConnectionTokenExpiresAt(socket, "2020-01-01T00:00:00.000Z");
        return Promise.resolve();
      },
    },
  ];
  for (const { reason, act } of cases) {
    await using f = await folder({ console: true });
    const files = await loggedWorkspace(f);
    const socket = Object.assign(createMockSocket(), { bufferedAmount: 0 });
    const follow = await handleWorkspaceLog(
      socket,
      f.ctx(),
      "r",
      { name: "data-y", follow: true },
      null,
      new AbortController().signal,
      { pollMs: 5 },
    );
    assert(follow !== undefined);
    const running = follow.run();
    await act(f, files, socket);
    await running;
    const last = frames(socket).at(-1) as Frame & {
      error?: { message: string; details?: { reason?: string } };
    };
    assertEquals(last.error?.code, "log_follow_ended", reason);
    assertEquals(last.error?.details?.reason, reason);
    assert(!last.error!.message.includes(f.dir), last.error!.message);
  }
  await using f = await folder({ console: true });
  const { log } = await loggedWorkspace(f);
  const socket = Object.assign(createMockSocket(), {
    bufferedAmount: 64 * 1024 * 1024,
  });
  const follow = await handleWorkspaceLog(
    socket,
    f.ctx(),
    "r",
    { name: "data-y", follow: true },
    null,
    new AbortController().signal,
    { pollMs: 5 },
  );
  assert(follow !== undefined);
  const running = follow.run();
  await Deno.writeTextFile(log, logLine("three"), { append: true });
  await running;
  const last = frames(socket).at(-1) as Frame & {
    error?: { details?: { reason?: string } };
  };
  assertEquals(last.error?.details?.reason, "lagged");
});

Deno.test("handleWorkspaceLog: an owner file that is not a regular file refuses the read", async () => {
  await using f = await folder({ console: true });
  const { owner } = await loggedWorkspace(f);
  await Deno.remove(owner);
  await Deno.mkdir(owner);
  const socket = createMockSocket();
  await handleWorkspaceLog(
    socket,
    f.ctx(),
    "r",
    { name: "data-y" },
    null,
    new AbortController().signal,
  );
  assertEquals(frames(socket)[0].error?.code, "log_unavailable");
});
