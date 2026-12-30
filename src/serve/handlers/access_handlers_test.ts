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

import { AccessCheckReplySchema } from "../reply_schemas.ts";
import {
  assert,
  assertEquals,
  assertGreater,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { SERVER_TOKEN_MODEL_TYPE } from "../../domain/models/access/server_token_model.ts";
import { UserError } from "../../domain/errors.ts";
import { UNREADABLE_CONTENT_CODE } from "../../domain/datastore/unreadable_content.ts";
import { ensureDir } from "@std/fs";
import { join } from "@std/path";
import { createServerTokenLock } from "../../infrastructure/persistence/server_token_lock.ts";
import { withMockedEnv } from "../../infrastructure/persistence/path_test_helpers.ts";
import { useUnscopedChangeReporterForTesting } from "../../infrastructure/persistence/unit_of_work_scope.ts";
import {
  handleAccessCanI,
  handleAccessCheck,
  handleAccessDelegationEnd,
  handleAccessDelegationList,
  handleAccessGrantList,
  handleAccessReload,
  handleAccessTokenList,
  handleAccessTokenReveal,
  handleAccessTokenRevoke,
  handleAccessTokenRotate,
  verdictOf,
  withServerTokenWriteLock,
} from "./access_handlers.ts";
import {
  type ConnectionContext,
  removeConnection,
  setConnectionCollectives,
  setConnectionToken,
  terminateTokenSessions,
} from "./shared.ts";
import type { AccessCheckPayload } from "../protocol.ts";
import type { DelegationRecord } from "../../domain/models/access/delegation_model.ts";
import type { DelegationStore } from "../delegation_store.ts";
import type { DelegationAuditRecord } from "../delegation_routes.ts";
import type {
  AccessDecisionService,
  AccessPrincipal,
  AccessResource,
} from "../../domain/access/access_decision_service.ts";
import type { Action } from "../../domain/access/action.ts";
import type { Principal } from "../../domain/access/principal.ts";
import type { PolicySnapshotLoader } from "../../domain/access/policy_snapshot_loader.ts";
import { GrantBasedAccessDecisionService } from "../../domain/access/grant_based_access_decision_service.ts";
import { PolicySnapshot } from "../../domain/access/policy_snapshot.ts";
import {
  type Grant,
  GRANT_MODEL_TYPE,
} from "../../domain/models/access/grant_model.ts";
import type {
  DatastoreSyncOptions,
  DatastoreSyncService,
} from "../../domain/datastore/datastore_sync_service.ts";
import { ACCESS_DATA_SUBDIRS } from "../access_data_poller.ts";
import { buildMarkDirtyHook } from "../../cli/repo_context.ts";
import { DefaultDatastorePathResolver } from "../../infrastructure/persistence/default_datastore_path_resolver.ts";
import { createRepositoryContext } from "../../infrastructure/persistence/repository_factory.ts";
import type { CustomDatastoreConfig } from "../../domain/datastore/datastore_config.ts";
import { createFileGrantStore } from "../../domain/access/grant_file_reconciler.ts";
import type {
  GrantUsernameResolver,
  UsernameLookup,
  UsernameResolutionRequest,
} from "../../domain/access/grant_username_resolution.ts";

interface CapturedExplainCall {
  principal: AccessPrincipal;
  action: Action;
  resource: AccessResource;
}

function createMockDecisionService(): {
  service: AccessDecisionService;
  calls: CapturedExplainCall[];
} {
  const calls: CapturedExplainCall[] = [];
  const service: AccessDecisionService = {
    decide(_p, _a, _r) {
      return {
        effect: "allow",
        grantId: "mock-grant",
        subject: { kind: "user" as const, name: "admin" },
      };
    },
    explain(principal, action, resource) {
      calls.push({ principal, action, resource });
      return [];
    },
    hasAnyGrantForKind() {
      return true;
    },
    decideAll() {
      return {
        effect: "allow",
        grantId: "mock-grant",
        subject: { kind: "user" as const, name: "admin" },
      };
    },
  };
  return { service, calls };
}

function createMockSocket(): WebSocket & { sent: string[] } {
  const sent: string[] = [];
  return {
    readyState: WebSocket.OPEN,
    send(data: string) {
      sent.push(data);
    },
    sent,
    close() {},
  } as unknown as WebSocket & { sent: string[] };
}

function createCtx(
  service: AccessDecisionService,
  mode: "none" | "token" | "oauth" = "token",
): ConnectionContext {
  return {
    repoDir: "/tmp/test",
    repoContext: {} as ConnectionContext["repoContext"],
    datastoreConfig: {
      type: "filesystem",
    } as ConnectionContext["datastoreConfig"],
    datastoreResolver: {} as ConnectionContext["datastoreResolver"],
    policySnapshotLoader: {
      decisionService: service,
    } as unknown as PolicySnapshotLoader,
    authConfig: {
      mode,
      admins: [],
      allowedCollectives: [],
      allowedUsers: [],
      oauthProvider: "",
      groupsField: "collectives",
      restrictedModelTypes: [],
      restrictedCommands: [],
      approveRequiresExplicitGrant: false,
      signalRequiresExplicitGrant: false,
      tagRequiresExplicitGrant: false,
      stepsRequireExplicitGrant: false,
    },
  };
}

Deno.test("handleAccessCheck: foreign subject evaluates with empty groups", async () => {
  const { service, calls } = createMockDecisionService();
  const socket = createMockSocket();
  const callerPrincipal: Principal = { kind: "user", id: "admin" };
  const ctx = createCtx(service);

  setConnectionCollectives(socket, ["acme-collective"], ["platform-eng"]);

  const payload: AccessCheckPayload = {
    subject: "user:stranger",
    action: "run",
    resource: "workflow:@acme/deploy",
  };

  await handleAccessCheck(socket, ctx, "req-1", payload, callerPrincipal);

  assertEquals(calls.length, 1);
  assertEquals(calls[0].principal.principal, { kind: "user", id: "stranger" });
  assertEquals(calls[0].principal.collectives, []);
  assertEquals(calls[0].principal.groups, []);

  const response = JSON.parse(socket.sent[0]);
  assertEquals(response.payload.collectives, []);
  assertEquals(response.payload.groups, []);
});

Deno.test("handleAccessCheck: self-check evaluates with caller groups", async () => {
  const { service, calls } = createMockDecisionService();
  const socket = createMockSocket();
  const callerPrincipal: Principal = { kind: "user", id: "admin" };
  const ctx = createCtx(service);

  setConnectionCollectives(
    socket,
    ["acme-collective"],
    ["platform-eng", "ops"],
  );

  const payload: AccessCheckPayload = {
    subject: "user:admin",
    action: "run",
    resource: "workflow:@acme/deploy",
  };

  await handleAccessCheck(socket, ctx, "req-1", payload, callerPrincipal);

  assertEquals(calls.length, 1);
  assertEquals(calls[0].principal.principal, { kind: "user", id: "admin" });
  assertEquals([...calls[0].principal.collectives], ["acme-collective"]);
  assertEquals([...calls[0].principal.groups], ["platform-eng", "ops"]);

  const response = JSON.parse(socket.sent[0]);
  assertEquals(response.payload.collectives, ["acme-collective"]);
  assertEquals(response.payload.groups, ["platform-eng", "ops"]);
});

Deno.test("handleAccessCheck: null principal evaluates with empty groups", async () => {
  const { service, calls } = createMockDecisionService();
  const socket = createMockSocket();
  const ctx = createCtx(service, "none");

  setConnectionCollectives(socket, ["acme-collective"], ["platform-eng"]);

  const payload: AccessCheckPayload = {
    subject: "user:anyone",
    action: "run",
    resource: "workflow:@acme/deploy",
  };

  await handleAccessCheck(socket, ctx, "req-1", payload, null);

  assertEquals(calls.length, 1);
  assertEquals(calls[0].principal.principal, { kind: "user", id: "anyone" });
  assertEquals(calls[0].principal.collectives, []);
  assertEquals(calls[0].principal.groups, []);
});

function createMockSyncService(): {
  service: DatastoreSyncService;
  pullCalls: DatastoreSyncOptions[];
  pushCalls: DatastoreSyncOptions[];
  markDirtyCalls: DatastoreSyncOptions[];
} {
  const pullCalls: DatastoreSyncOptions[] = [];
  const pushCalls: DatastoreSyncOptions[] = [];
  const markDirtyCalls: DatastoreSyncOptions[] = [];
  const service: DatastoreSyncService = {
    pullChanged(
      options?: DatastoreSyncOptions,
    ): Promise<number | void> {
      pullCalls.push(options ?? {});
      return Promise.resolve(0);
    },
    pushChanged(options?: DatastoreSyncOptions): Promise<number | void> {
      pushCalls.push(options ?? {});
      return Promise.resolve(0);
    },
    markDirty(options?: DatastoreSyncOptions): Promise<void> {
      markDirtyCalls.push(options ?? {});
      return Promise.resolve();
    },
  };
  return { service, pullCalls, pushCalls, markDirtyCalls };
}

function createMockUnifiedDataRepo() {
  return {
    findAllForType() {
      return Promise.resolve([]);
    },
    getContent() {
      return Promise.resolve(null);
    },
  };
}

function createReloadCtx(
  syncService?: DatastoreSyncService,
): ConnectionContext {
  let loadCalled = false;
  return {
    repoDir: "/tmp/test-reload-nonexistent",
    repoContext: {
      catalogStore: { invalidate() {} },
      eventBus: { subscribe() {} },
      definitionRepo: { save() {} },
      unifiedDataRepo: createMockUnifiedDataRepo(),
    } as unknown as ConnectionContext["repoContext"],
    datastoreConfig: {
      type: "filesystem",
    } as ConnectionContext["datastoreConfig"],
    datastoreResolver: {} as ConnectionContext["datastoreResolver"],
    syncService,
    policySnapshotLoader: {
      loadWithCounts() {
        loadCalled = true;
        return Promise.resolve({ grantCount: 0, groupCount: 0 });
      },
      get _loadCalled() {
        return loadCalled;
      },
    } as unknown as PolicySnapshotLoader,
    authConfig: {
      mode: "none" as const,
      admins: [],
      allowedCollectives: [],
      allowedUsers: [],
      oauthProvider: "",
      groupsField: "collectives",
      restrictedModelTypes: [],
      restrictedCommands: [],
      approveRequiresExplicitGrant: false,
      signalRequiresExplicitGrant: false,
      tagRequiresExplicitGrant: false,
      stepsRequireExplicitGrant: false,
    },
  };
}

Deno.test("handleAccessReload: pulls remote access data before loading snapshot when syncService present", async () => {
  const { service: syncService, pullCalls } = createMockSyncService();
  const ctx = createReloadCtx(syncService);
  const socket = createMockSocket();

  await handleAccessReload(socket, ctx, "req-reload", null);

  assertGreater(pullCalls.length, 0);
  assertEquals(pullCalls[0].subdirs, [...ACCESS_DATA_SUBDIRS]);

  const response = JSON.parse(socket.sent[0]);
  assertEquals(response.payload.success, true);
});

Deno.test("handleAccessReload: pushes reconciled grants to remote datastore before pulling", async () => {
  const { service: syncService, pushCalls, pullCalls, markDirtyCalls } =
    createMockSyncService();
  const ctx = createReloadCtx(syncService);
  const socket = createMockSocket();

  await handleAccessReload(socket, ctx, "req-reload", null);

  // the handler itself sends no bare markDirty(), which would set
  // bulkInvalidated and turn the push into a walk of the whole cache; per-path
  // marks come from the repositories, which this mock does not wire
  assertEquals(markDirtyCalls, []);
  assertGreater(pushCalls.length, 0);
  assertGreater(pullCalls.length, 0);

  const response = JSON.parse(socket.sent[0]);
  assertEquals(response.payload.success, true);
});

Deno.test("handleAccessReload: a failed push still pulls, loads the snapshot and replies success", async () => {
  const { service: syncService, pushCalls, pullCalls } =
    createMockSyncService();
  syncService.pushChanged = (options?: DatastoreSyncOptions) => {
    pushCalls.push(options ?? {});
    return Promise.reject(new Error("datastore unreachable"));
  };
  const ctx = createReloadCtx(syncService);
  const socket = createMockSocket();

  await handleAccessReload(socket, ctx, "req-reload", null);

  assertEquals(pushCalls.length, 1);
  assertEquals(pullCalls.length, 1);
  const response = JSON.parse(socket.sent[0]);
  assertEquals(response.payload.success, true);
});

Deno.test("handleAccessReload: works without syncService (local-only mode)", async () => {
  const ctx = createReloadCtx(undefined);
  const socket = createMockSocket();

  await handleAccessReload(socket, ctx, "req-reload", null);

  const response = JSON.parse(socket.sent[0]);
  assertEquals(response.payload.success, true);
});

function makeGrant(overrides: Partial<Grant> = {}): Grant {
  return {
    id: crypto.randomUUID(),
    subject: { kind: "user", name: "resumer" },
    effect: "allow",
    actions: ["run", "read"],
    resource: { kind: "workflow", pattern: "*" },
    state: "active",
    source: "method",
    createdBy: { kind: "user", id: "admin" },
    createdAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function createPolicyCtx(
  grants: Grant[],
  runImpliesApprove: boolean,
  runImpliesSignal = true,
  writeImpliesTag = true,
): ConnectionContext {
  const snapshot = new PolicySnapshot(grants, []);
  const decisionService = new GrantBasedAccessDecisionService(snapshot, {
    runImpliesApprove,
    runImpliesSignal,
    writeImpliesTag,
  });
  const ctx = createCtx(decisionService);
  return {
    ...ctx,
    policySnapshotLoader: {
      snapshot,
      decisionService,
    } as unknown as PolicySnapshotLoader,
    authConfig: {
      ...ctx.authConfig!,
      approveRequiresExplicitGrant: !runImpliesApprove,
      signalRequiresExplicitGrant: !runImpliesSignal,
      tagRequiresExplicitGrant: !writeImpliesTag,
    },
  };
}

const RESUMER: Principal = { kind: "user", id: "resumer" };

Deno.test("handleAccessCanI: listing shows approve implied by a run grant", async () => {
  const socket = createMockSocket();
  const ctx = createPolicyCtx([makeGrant()], true);

  await handleAccessCanI(socket, ctx, "req-1", {}, RESUMER);

  const payload = JSON.parse(socket.sent[0]).payload;
  assertEquals(payload.approveRequiresExplicitGrant, false);
  assertEquals(
    payload.decisions.map((d: { action: string; impliedBy?: string }) => [
      d.action,
      d.impliedBy,
    ]),
    [
      ["run", undefined],
      ["read", undefined],
      ["approve", "run"],
      ["signal", "run"],
    ],
  );
  assertEquals(payload.signalRequiresExplicitGrant, false);
});

Deno.test("handleAccessCanI: listing omits implied signal when signal requires an explicit grant", async () => {
  const socket = createMockSocket();
  const ctx = createPolicyCtx([makeGrant()], true, false);

  await handleAccessCanI(socket, ctx, "req-1", {}, RESUMER);

  const payload = JSON.parse(socket.sent[0]).payload;
  assertEquals(payload.signalRequiresExplicitGrant, true);
  assertEquals(
    payload.decisions.map((d: { action: string }) => d.action),
    ["run", "read", "approve"],
  );
});

Deno.test("handleAccessCanI: specific signal check carries impliedBy", async () => {
  const socket = createMockSocket();
  const ctx = createPolicyCtx([makeGrant()], true);

  await handleAccessCanI(
    socket,
    ctx,
    "req-1",
    { action: "signal", resource: "workflow:@acme/deploy" },
    RESUMER,
  );

  const payload = JSON.parse(socket.sent[0]).payload;
  assertEquals(payload.decisions.length, 1);
  assertEquals(payload.decisions[0].effect, "allow");
  assertEquals(payload.decisions[0].impliedBy, "run");
});

Deno.test("handleAccessCanI: listing shows tag implied by a write grant, unless tag requires an explicit grant (swamp-club#3085)", async () => {
  for (const writeImpliesTag of [true, false]) {
    const socket = createMockSocket();
    const ctx = createPolicyCtx(
      [makeGrant({ actions: ["write"] })],
      true,
      true,
      writeImpliesTag,
    );

    await handleAccessCanI(socket, ctx, "req-1", {}, RESUMER);

    const payload = JSON.parse(socket.sent[0]).payload;
    assertEquals(payload.tagRequiresExplicitGrant, !writeImpliesTag);
    assertEquals(
      payload.decisions.map((d: { action: string; impliedBy?: string }) => [
        d.action,
        d.impliedBy,
      ]),
      writeImpliesTag
        ? [["write", undefined], ["tag", "write"]]
        : [["write", undefined]],
    );
  }
});

Deno.test("handleAccessCanI: listing omits implied approve when approve requires an explicit grant", async () => {
  const socket = createMockSocket();
  const ctx = createPolicyCtx([makeGrant()], false);

  await handleAccessCanI(socket, ctx, "req-1", {}, RESUMER);

  const payload = JSON.parse(socket.sent[0]).payload;
  assertEquals(payload.approveRequiresExplicitGrant, true);
  assertEquals(
    payload.decisions.map((d: { action: string }) => d.action),
    ["run", "read", "signal"],
  );
});

Deno.test("handleAccessCanI: listing keeps approve implied by a deny on run in both policies", async () => {
  for (const runImpliesApprove of [true, false]) {
    const socket = createMockSocket();
    const ctx = createPolicyCtx(
      [makeGrant({ effect: "deny", actions: ["run"] })],
      runImpliesApprove,
    );

    await handleAccessCanI(socket, ctx, "req-1", {}, RESUMER);

    const payload = JSON.parse(socket.sent[0]).payload;
    assertEquals(
      payload.decisions.map((
        d: { action: string; effect: string; impliedBy?: string },
      ) => [d.action, d.effect, d.impliedBy]),
      [
        ["run", "deny", undefined],
        ["approve", "deny", "run"],
        ["signal", "deny", "run"],
      ],
    );
  }
});

Deno.test("handleAccessCanI: specific approve check carries impliedBy", async () => {
  const socket = createMockSocket();
  const ctx = createPolicyCtx([makeGrant()], true);

  await handleAccessCanI(
    socket,
    ctx,
    "req-1",
    { action: "approve", resource: "workflow:@acme/deploy" },
    RESUMER,
  );

  const payload = JSON.parse(socket.sent[0]).payload;
  assertEquals(payload.decisions.length, 1);
  assertEquals(payload.decisions[0].effect, "allow");
  assertEquals(payload.decisions[0].impliedBy, "run");
  assertEquals(payload.approveRequiresExplicitGrant, false);
});

Deno.test("handleAccessCheck: reports the approval policy and omits run-only grants when approve requires an explicit grant", async () => {
  const socket = createMockSocket();
  const policyCtx = createPolicyCtx([makeGrant()], false);
  // access.check requires admin; auth mode none lets the check itself run.
  const ctx = {
    ...policyCtx,
    authConfig: { ...policyCtx.authConfig!, mode: "none" as const },
  };

  await handleAccessCheck(
    socket,
    ctx,
    "req-1",
    {
      subject: "user:resumer",
      action: "approve",
      resource: "workflow:@acme/deploy",
    },
    null,
  );

  const payload = JSON.parse(socket.sent[0]).payload;
  assertEquals(payload.approveRequiresExplicitGrant, true);
  assertEquals(payload.decisions, []);
});

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const tempDir = await Deno.makeTempDir();
  try {
    await fn(tempDir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(tempDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(tempDir, { recursive: true });
    }
  }
}

// models a concurrent push landing right after each mark: repositories mark a
// path before writing it, so that push finds it absent, takes it as a delete
// and clears the mark; only later marks stay set
function createRacingSyncService(cacheRoot: string): {
  service: DatastoreSyncService;
  marks: Array<string | undefined>;
  dirtyAtPush: string[][];
} {
  const dirty = new Set<string>();
  const marks: Array<string | undefined> = [];
  const dirtyAtPush: string[][] = [];
  const service: DatastoreSyncService = {
    pullChanged: () => Promise.resolve(0),
    pushChanged: () => {
      dirtyAtPush.push([...dirty]);
      dirty.clear();
      return Promise.resolve(0);
    },
    async markDirty(options?: DatastoreSyncOptions): Promise<void> {
      marks.push(options?.relPath);
      if (!options?.relPath) return;
      try {
        await Deno.stat(join(cacheRoot, options.relPath));
        dirty.add(options.relPath);
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
        dirty.delete(options.relPath);
      }
    },
  };
  return { service, marks, dirtyAtPush };
}

async function unscopedWritesDuring(
  fn: () => Promise<unknown>,
): Promise<string[]> {
  const unscoped: string[] = [];
  const dispose = useUnscopedChangeReporterForTesting(({ caller }) => {
    if (
      caller?.file.startsWith("src/") && !caller.file.endsWith("_test.ts")
    ) {
      unscoped.push(`${caller.file}:${caller.line}`);
    }
  });
  try {
    await fn();
  } finally {
    dispose();
  }
  return unscoped;
}

Deno.test("handleAccessReload: re-marks the paths reconcile wrote, per path, before the push (swamp-club#2415)", async () => {
  await withTempDir(async (dir) => {
    const repoDir = join(dir, "repo");
    const cacheRoot = join(dir, "cache");
    await ensureDir(join(repoDir, "grants"));
    await ensureDir(cacheRoot);
    await Deno.writeTextFile(
      join(repoDir, "grants", "team.yaml"),
      `grants:
  - subject: "idp-group:platform-eng"
    effect: allow
    actions: [run]
    resource: "workflow:@acme/*"
`,
    );

    const { service, marks, dirtyAtPush } = createRacingSyncService(
      cacheRoot,
    );
    const datastoreConfig: CustomDatastoreConfig = {
      type: "@test/remote",
      config: {},
      datastorePath: join(dir, "remote"),
      cachePath: cacheRoot,
    };
    const repoContext = createRepositoryContext({
      repoDir,
      datastoreResolver: new DefaultDatastorePathResolver(
        repoDir,
        datastoreConfig,
      ),
      markDirty: buildMarkDirtyHook(service, cacheRoot, repoDir),
    });
    try {
      const ctx: ConnectionContext = {
        ...createReloadCtx(service),
        repoDir,
        repoContext,
        datastoreConfig,
      };

      // the reconcile writes stage into a root unit, not through signalChange's
      // fallback
      const unscoped = await unscopedWritesDuring(() =>
        handleAccessReload(createMockSocket(), ctx, "req-1", null)
      );
      assertEquals(unscoped, []);

      // A bare markDirty() sets bulkInvalidated and turns the push into a
      // walk of the whole cache.
      assertEquals(
        marks.filter((m) => m === undefined),
        [],
        "reload must not call bare markDirty()",
      );
      assertEquals(dirtyAtPush.length, 1);
      const pushed = dirtyAtPush[0];
      assert(
        pushed.some((p) =>
          p.startsWith("auto-definitions/") && p.endsWith(".yaml")
        ),
        `grant definition must still be marked at the push, got ${pushed}`,
      );
      assert(
        pushed.some((p) => p.endsWith("/grant-main")),
        `grant data must still be marked at the push, got ${pushed}`,
      );

      marks.length = 0;
      await handleAccessReload(createMockSocket(), ctx, "req-2", null);
      assertEquals(marks, []);
      assertEquals(dirtyAtPush[1], []);
    } finally {
      repoContext.catalogStore.close();
    }
  });
});

function bindSession(name: string): { closes: number[] } {
  const closes: number[] = [];
  const socket = {
    readyState: WebSocket.OPEN,
    send() {},
    close(code?: number) {
      closes.push(code ?? 0);
      removeConnection(socket);
    },
  } as unknown as WebSocket;
  setConnectionCollectives(socket, [], [], "user:alice");
  setConnectionToken(socket, {
    name,
    createdAt: "2026-01-01T00:00:00.000Z",
    principalId: "user:alice",
  });
  return { closes };
}

function cleanupSessions(name: string): void {
  terminateTokenSessions(name, {
    code: 1000,
    reason: "test cleanup",
    cause: "revoked",
    initiatedBy: "system",
  });
}

const failingCtx = () => createCtx(createMockDecisionService().service);

Deno.test("handleAccessTokenRevoke: a failed revoke closes no sessions", async () => {
  const name = `tok-${crypto.randomUUID()}`;
  const session = bindSession(name);
  const caller = createMockSocket();

  await handleAccessTokenRevoke(
    caller,
    failingCtx(),
    "req-1",
    { name },
    new AbortController(),
    { kind: "user", id: "admin" },
  );

  assertEquals(JSON.parse(caller.sent[0]).type, "error");
  assertEquals(session.closes, []);
  cleanupSessions(name);
});

Deno.test("handleAccessTokenRotate: a failed rotate closes no sessions", async () => {
  const name = `tok-${crypto.randomUUID()}`;
  const session = bindSession(name);
  const caller = createMockSocket();

  await handleAccessTokenRotate(
    caller,
    failingCtx(),
    "req-1",
    { name },
    new AbortController(),
    { kind: "user", id: "admin" },
  );

  assertEquals(JSON.parse(caller.sent[0]).type, "error");
  assertEquals(session.closes, []);
  cleanupSessions(name);
});

Deno.test("handleAccessReload: --grants-dir and --grants-file grants keep their source when mounted at another path (swamp-club#2848)", async () => {
  await withTempDir(async (dir) => {
    const repoDir = join(dir, "repo");
    await ensureDir(join(repoDir, "grants"));
    const denyYaml = `grants:
  - subject: "user:mallory"
    effect: deny
    actions: [run]
    resource: "workflow:*"
`;
    const allowYaml = `grants:
  - subject: "user:adam"
    effect: allow
    actions: [run]
    resource: "workflow:*"
`;
    for (const mount of ["a", "b"]) {
      await ensureDir(join(dir, mount, "grants-dir"));
      await Deno.writeTextFile(
        join(dir, mount, "grants-dir", "deny.yaml"),
        denyYaml,
      );
      await Deno.writeTextFile(join(dir, mount, "external.yaml"), allowYaml);
    }

    const repoContext = createRepositoryContext({ repoDir });
    try {
      const reloadFrom = async (mount: string) => {
        const socket = createMockSocket();
        const ctx: ConnectionContext = {
          ...createReloadCtx(),
          repoDir,
          repoContext,
          grantsDir: join(dir, mount, "grants-dir"),
          grantsFile: join(dir, mount, "external.yaml"),
        };
        await handleAccessReload(socket, ctx, `req-${mount}`, null);
        return JSON.parse(socket.sent[0]).payload as {
          success: boolean;
          fileResults?: Array<
            { filename: string; created: number; revoked: number }
          >;
        };
      };

      const first = await reloadFrom("a");
      assertEquals(first.success, true);
      assertEquals(
        first.fileResults?.map((f) => [f.filename, f.created, f.revoked]),
        [["grants-file", 1, 0], ["grants-dir/deny.yaml", 1, 0]],
      );

      const second = await reloadFrom("b");
      assertEquals(second.success, true);
      assertEquals(
        second.fileResults?.map((f) => [f.filename, f.created, f.revoked]),
        [["grants-file", 0, 0], ["grants-dir/deny.yaml", 0, 0]],
      );

      const stored = await createFileGrantStore(
        repoContext.definitionRepo,
        repoContext.definitionRepo,
        repoContext.unifiedDataRepo,
      ).queryFileGrants();
      assertEquals(
        [...stored.values()]
          .map(({ grant }) => `${grant.source} ${grant.state}`)
          .sort(),
        ["file:grants-dir/deny.yaml active", "file:grants-file active"],
      );
    } finally {
      repoContext.catalogStore.close();
    }
  });
});

function lockCtx(
  dir: string,
  allow: boolean,
  definitions: Record<string, string> = {},
): ConnectionContext {
  const { service } = createMockDecisionService();
  const ctx = createCtx(
    allow ? service : { ...service, decide: () => null },
  );
  return {
    ...ctx,
    datastoreConfig: { type: "filesystem", path: dir },
    repoContext: { definitionRepo: definitionsNamed(definitions) },
  } as unknown as ConnectionContext;
}

function definitionsNamed(byId: Record<string, string>) {
  const isServerToken = (type: { normalized: string }) =>
    type.normalized === SERVER_TOKEN_MODEL_TYPE.normalized;
  return {
    findByName: (type: { normalized: string }, name: string) => {
      const id = Object.keys(byId).find((key) => byId[key] === name);
      return Promise.resolve(
        isServerToken(type) && id ? { id, name } : null,
      );
    },
    findById: (type: { normalized: string }, id: string) =>
      Promise.resolve(
        isServerToken(type) && id in byId ? { id, name: byId[id] } : null,
      ),
  };
}

Deno.test("withServerTokenWriteLock: an admin's operation runs holding the token's name lock", async () => {
  await withTempDir(async (dir) => {
    const ctx = lockCtx(dir, true);
    const name = `tok-${crypto.randomUUID()}`;
    const observer = await createServerTokenLock(ctx.datastoreConfig, name);
    let heldDuring = false;

    await withServerTokenWriteLock(
      createMockSocket(),
      ctx,
      "req-1",
      { kind: "user", id: "admin" },
      name,
      async () => {
        heldDuring = (await observer.inspect()) !== null;
      },
    );

    assertEquals(heldDuring, true);
    assertEquals(await observer.inspect(), null);
  });
});

Deno.test("withServerTokenWriteLock: a caller the handler will refuse takes no lock", async () => {
  await withTempDir(async (dir) => {
    const ctx = lockCtx(dir, false);
    const name = `tok-${crypto.randomUUID()}`;
    const observer = await createServerTokenLock(ctx.datastoreConfig, name);
    const socket = createMockSocket();
    let ran = false;
    let heldDuring = true;

    await withServerTokenWriteLock(
      socket,
      ctx,
      "req-1",
      { kind: "user", id: "mallory" },
      name,
      async () => {
        ran = true;
        heldDuring = (await observer.inspect()) !== null;
      },
    );

    // The handler still runs, to reply and audit the refusal itself.
    assertEquals(ran, true);
    assertEquals(heldDuring, false);
    assertEquals(socket.sent, []);
  });
});

Deno.test("withServerTokenWriteLock: a lock held elsewhere is reported to the client, and the operation does not run", async () => {
  await withTempDir(async (dir) => {
    const ctx = lockCtx(dir, true);
    const name = `tok-${crypto.randomUUID()}`;
    const holder = await createServerTokenLock(ctx.datastoreConfig, name);
    const socket = createMockSocket();
    let ran = false;

    await holder.acquire();
    try {
      await withMockedEnv(
        { SWAMP_LOCK_TIMEOUT_MS: "200" },
        () =>
          withServerTokenWriteLock(
            socket,
            ctx,
            "req-1",
            { kind: "user", id: "admin" },
            name,
            () => {
              ran = true;
              return Promise.resolve();
            },
          ),
      );
    } finally {
      await holder.release();
    }

    assertEquals(ran, false);
    const reply = JSON.parse(socket.sent[0]);
    assertEquals(reply.type, "error");
    // The code and details of serve's other lock timeouts, so a client
    // retries this one the same way; the message names the token.
    assertEquals(reply.error.code, "lock_timeout");
    assertEquals(reply.error.details, {
      retryable: true,
      exceptionType: "LockTimeoutError",
    });
    assert(reply.error.message.includes(`Server token '${name}'`));
  });
});

Deno.test("withServerTokenWriteLock: a lock that cannot be created is reported to the client, and the operation does not run", async () => {
  await withTempDir(async (dir) => {
    // A file where the datastore directory should be: the lock file cannot
    // be created under it.
    const notADir = join(dir, "datastore");
    await Deno.writeTextFile(notADir, "");
    const ctx = lockCtx(notADir, true);
    const socket = createMockSocket();
    let ran = false;

    await withServerTokenWriteLock(
      socket,
      ctx,
      "req-1",
      { kind: "user", id: "admin" },
      "tok",
      () => {
        ran = true;
        return Promise.resolve();
      },
    );

    assertEquals(ran, false);
    assertEquals(socket.sent.length, 1);
    assertEquals(
      JSON.parse(socket.sent[0]).error.code,
      "access_token_lock_failed",
    );
  });
});

Deno.test("withServerTokenWriteLock: an error from the operation itself is not answered twice", async () => {
  await withTempDir(async (dir) => {
    const ctx = lockCtx(dir, true);
    const socket = createMockSocket();

    await assertRejects(
      () =>
        withServerTokenWriteLock(
          socket,
          ctx,
          "req-1",
          { kind: "user", id: "admin" },
          "tok",
          () => Promise.reject(new Error("handler bug")),
        ),
      Error,
      "handler bug",
    );

    assertEquals(socket.sent, []);
    const observer = await createServerTokenLock(ctx.datastoreConfig, "tok");
    assertEquals(await observer.inspect(), null);
  });
});

Deno.test("withServerTokenWriteLock: a token named by definition id takes the lock of its name", async () => {
  await withTempDir(async (dir) => {
    const id = crypto.randomUUID();
    const name = `tok-${crypto.randomUUID()}`;
    const ctx = lockCtx(dir, true, { [id]: name });
    const byName = await createServerTokenLock(ctx.datastoreConfig, name);
    const byId = await createServerTokenLock(ctx.datastoreConfig, id);
    let nameHeld = false;
    let idHeld = true;

    await withServerTokenWriteLock(
      createMockSocket(),
      ctx,
      "req-1",
      { kind: "user", id: "admin" },
      id,
      async () => {
        nameHeld = (await byName.inspect()) !== null;
        idHeld = (await byId.inspect()) !== null;
      },
    );

    assertEquals(nameHeld, true);
    assertEquals(idHeld, false);
  });
});

const PROD_VAULT = {
  id: "vault-id-1",
  name: "prod-db",
  type: "local_encryption",
};

function withVaultRepo(ctx: ConnectionContext): ConnectionContext {
  const byName = (name: string) =>
    Promise.resolve(name === PROD_VAULT.name ? PROD_VAULT : null);
  return {
    ...ctx,
    repoContext: {
      vaultConfigRepo: {
        findByName: byName,
        findById: (_type: string, id: string) =>
          Promise.resolve(id === PROD_VAULT.id ? PROD_VAULT : null),
        findAll: () => Promise.resolve([PROD_VAULT]),
      },
    } as unknown as ConnectionContext["repoContext"],
  };
}

Deno.test("handleAccessCanI: explains vault:<name> as the vault it resolves to, by name or id", async () => {
  for (const named of ["prod-db", PROD_VAULT.id]) {
    const { service, calls } = createMockDecisionService();
    const socket = createMockSocket();
    await handleAccessCanI(
      socket,
      withVaultRepo(createCtx(service)),
      "req-1",
      { action: "read", resource: `vault:${named}` },
      RESUMER,
    );
    assertEquals(calls.length, 1, named);
    assertEquals(calls[0].resource, {
      kind: "vault",
      name: "prod-db",
      fields: { name: "prod-db" },
    });
  }
});

Deno.test("handleAccessCanI: explains an unknown vault by its name and a wildcard as a check on the kind", async () => {
  const { service, calls } = createMockDecisionService();
  const ctx = withVaultRepo(createCtx(service));
  await handleAccessCanI(
    createMockSocket(),
    ctx,
    "req-1",
    { action: "read", resource: "vault:missing" },
    RESUMER,
  );
  await handleAccessCanI(
    createMockSocket(),
    ctx,
    "req-2",
    { action: "read", resource: "vault:prod-*" },
    RESUMER,
  );
  assertEquals(calls.map((c) => c.resource), [
    { kind: "vault", name: "missing", fields: { name: "missing" } },
    { kind: "vault", name: "prod-*", fields: { name: "*" }, scope: "kind" },
  ]);
});

Deno.test("handleAccessCheck: reports the vault grants that decide vault:<name>", async () => {
  const policyCtx = createPolicyCtx([
    makeGrant({
      subject: { kind: "user", name: "resumer" },
      actions: ["read"],
      resource: { kind: "vault", pattern: "prod-*" },
    }),
    makeGrant({
      subject: { kind: "user", name: "resumer" },
      effect: "deny",
      actions: ["read"],
      resource: { kind: "vault", pattern: "prod-db" },
    }),
  ], true);
  const ctx = withVaultRepo({
    ...policyCtx,
    authConfig: { ...policyCtx.authConfig!, mode: "none" },
  });
  const socket = createMockSocket();
  await handleAccessCheck(socket, ctx, "req-1", {
    subject: "user:resumer",
    action: "read",
    resource: `vault:${PROD_VAULT.id}`,
  }, RESUMER);
  const payload = JSON.parse(socket.sent[0]).payload;
  assertEquals(
    payload.decisions.map((d: { effect: string }) => d.effect),
    ["deny", "allow"],
  );
});

Deno.test("handleAccessCheck: --method checks a method-scoped vault grant against that verb, request and run time alike", async () => {
  const putOnly = makeGrant({
    subject: { kind: "user", name: "resumer" },
    actions: ["read", "write"],
    resource: { kind: "vault", pattern: "prod-db" },
    methods: ["put"],
  });
  const policyCtx = createPolicyCtx([putOnly], true);
  const ctx = withVaultRepo({
    ...policyCtx,
    authConfig: { ...policyCtx.authConfig!, mode: "none" },
  });
  const check = async (action: string, method?: string) => {
    const socket = createMockSocket();
    await handleAccessCheck(socket, ctx, "req", {
      subject: "user:resumer",
      action,
      resource: "vault:prod-db",
      ...(method ? { method } : {}),
    }, RESUMER);
    return JSON.parse(socket.sent[0]).payload;
  };
  const put = await check("write", "put");
  assertEquals(put.method, "put");
  assertEquals(put.decisions.map((d: { grantId: string }) => d.grantId), [
    putOnly.id,
  ]);
  assertEquals(put.runVaultAccess.allowed, true);

  const get = await check("read", "get");
  assertEquals(get.decisions, []);
  assertEquals(get.runVaultAccess.allowed, false);

  const noMethod = await check("read");
  assertEquals(noMethod.method, undefined);
  assertEquals(noMethod.decisions, []);
});

Deno.test("handleAccessCanI: a concrete vault also reports the run-time decision for the caller", async () => {
  const allow = makeGrant({
    subject: { kind: "user", name: "resumer" },
    actions: ["read"],
    resource: { kind: "vault", pattern: "prod-db" },
  });
  const policyCtx = createPolicyCtx([allow], true);
  const ctx = withVaultRepo({
    ...policyCtx,
    authConfig: { ...policyCtx.authConfig!, mode: "token" },
  });
  const allowed = createMockSocket();
  await handleAccessCanI(allowed, ctx, "req-1", {
    action: "read",
    resource: `vault:${PROD_VAULT.id}`,
  }, RESUMER);
  assertEquals(JSON.parse(allowed.sent[0]).payload.runVaultAccess, {
    vault: "prod-db",
    action: "read",
    allowed: true,
    restricted: true,
    rule: "vault-allow",
    reason: `allowed by grant ${allow.id}`,
    grantId: allow.id,
  });
  const refused = createMockSocket();
  await handleAccessCanI(refused, ctx, "req-2", {
    action: "read",
    resource: "vault:erp",
  }, RESUMER);
  const report = JSON.parse(refused.sent[0]).payload.runVaultAccess;
  assertEquals(report.allowed, false);
  assertEquals(report.restricted, true);
  assertEquals(report.rule, "vault-scoped");
  const wildcard = createMockSocket();
  await handleAccessCanI(wildcard, ctx, "req-3", {
    action: "read",
    resource: "vault:prod-*",
  }, RESUMER);
  assertEquals(JSON.parse(wildcard.sent[0]).payload.runVaultAccess, undefined);
});

Deno.test("handleAccessCheck: a trigger principal's run-time decision says it covers every scheduled or webhook run", async () => {
  const policyCtx = createPolicyCtx([], true);
  const ctx = withVaultRepo({
    ...policyCtx,
    authConfig: { ...policyCtx.authConfig!, mode: "none" },
  });
  const socket = createMockSocket();
  await handleAccessCheck(socket, ctx, "req-1", {
    subject: "service:scheduler",
    action: "read",
    resource: "vault:prod-db",
  }, RESUMER);
  const report = JSON.parse(socket.sent[0]).payload.runVaultAccess;
  assertEquals(report.allowed, true);
  assertEquals(report.rule, "no-vault-grants");
  assertEquals(report.triggerScope, "every scheduled or webhook run");
});

Deno.test("handleAccessCheck: another subject's run-time vault decision uses the IdP groups the request simulates", async () => {
  const opsAllow = makeGrant({
    subject: { kind: "idp-group", name: "ops" },
    actions: ["read"],
    resource: { kind: "vault", pattern: "prod-db" },
  });
  const policyCtx = createPolicyCtx([opsAllow], true);
  const ctx = withVaultRepo({
    ...policyCtx,
    authConfig: { ...policyCtx.authConfig!, mode: "none" },
  });
  const socket = createMockSocket();
  await handleAccessCheck(socket, ctx, "req-1", {
    subject: "user:stranger",
    action: "read",
    resource: "vault:prod-db",
    groups: ["ops"],
    collectives: ["acme"],
  }, RESUMER);
  const payload = JSON.parse(socket.sent[0]).payload;
  assertEquals(payload.groups, ["ops"]);
  assertEquals(payload.collectives, ["acme"]);
  assertEquals(
    payload.decisions.map((d: { grantId: string }) => d.grantId),
    [opsAllow.id],
  );
  assertEquals(payload.runVaultAccess.rule, "vault-allow");
  assertEquals(payload.runVaultAccess.grantId, opsAllow.id);
  assertEquals(
    payload.runVaultAccess.reason,
    `allowed by grant ${opsAllow.id}`,
  );
});

Deno.test("handleAccessCheck: another subject's run-time vault decision without simulated groups says IdP groups are not included", async () => {
  const policyCtx = createPolicyCtx([
    makeGrant({
      subject: { kind: "idp-group", name: "ops" },
      actions: ["read"],
      resource: { kind: "vault", pattern: "prod-db" },
    }),
  ], true);
  const ctx = withVaultRepo({
    ...policyCtx,
    authConfig: { ...policyCtx.authConfig!, mode: "none" },
  });
  const other = createMockSocket();
  await handleAccessCheck(other, ctx, "req-1", {
    subject: "user:stranger",
    action: "read",
    resource: "vault:prod-db",
  }, RESUMER);
  const report = JSON.parse(other.sent[0]).payload.runVaultAccess;
  assertEquals(report.rule, "unscoped");
  assertStringIncludes(
    report.reason,
    "IdP-group and collective memberships are not included",
  );
  const self = createMockSocket();
  await handleAccessCheck(self, ctx, "req-2", {
    subject: "user:resumer",
    action: "read",
    resource: "vault:prod-db",
  }, RESUMER);
  const selfReport = JSON.parse(self.sent[0]).payload.runVaultAccess;
  assertEquals(selfReport.reason.includes("not included"), false);
});

Deno.test("handleAccessCheck: another subject's run-time vault decision names only the memberships it was not given", async () => {
  const policyCtx = createPolicyCtx([
    makeGrant({
      subject: { kind: "collective", name: "acme" },
      actions: ["read"],
      resource: { kind: "vault", pattern: "prod-db" },
    }),
  ], true);
  const ctx = withVaultRepo({
    ...policyCtx,
    authConfig: { ...policyCtx.authConfig!, mode: "none" },
  });
  const groupsOnly = createMockSocket();
  await handleAccessCheck(groupsOnly, ctx, "req-1", {
    subject: "user:stranger",
    action: "read",
    resource: "vault:prod-db",
    groups: ["ops"],
  }, RESUMER);
  const groupsOnlyReport = JSON.parse(groupsOnly.sent[0]).payload
    .runVaultAccess;
  assertStringIncludes(
    groupsOnlyReport.reason,
    "(collective memberships are not included",
  );
  const withCollective = createMockSocket();
  await handleAccessCheck(withCollective, ctx, "req-2", {
    subject: "user:stranger",
    action: "read",
    resource: "vault:prod-db",
    collectives: ["acme"],
  }, RESUMER);
  const withCollectiveReport = JSON.parse(withCollective.sent[0]).payload
    .runVaultAccess;
  assertEquals(withCollectiveReport.rule, "vault-allow");
  assertStringIncludes(
    withCollectiveReport.reason,
    "(IdP-group memberships are not included",
  );
});

Deno.test("handleAccessCanI: a collective grant allows a member whose session has no IdP groups", async () => {
  const collectiveGrant = makeGrant({
    subject: { kind: "collective", name: "blaze-commerce" },
    actions: ["read"],
    resource: { kind: "workflow", pattern: "*" },
  });
  const idpGrant = makeGrant({
    subject: { kind: "idp-group", name: "blaze-commerce" },
    actions: ["run"],
    resource: { kind: "workflow", pattern: "*" },
  });
  const ctx = createPolicyCtx([collectiveGrant, idpGrant], true);
  const member: Principal = { kind: "user", id: "6ae1559c2f9a1d891ab4d056" };

  const check = createMockSocket();
  setConnectionCollectives(check, ["jayr", "blaze-commerce"], []);
  await handleAccessCanI(check, ctx, "req-1", {
    action: "read",
    resource: "workflow:plugin-health",
  }, member);
  const decisions = JSON.parse(check.sent[0]).payload.decisions;
  assertEquals(decisions.length, 1);
  assertEquals(decisions[0].effect, "allow");
  assertEquals(decisions[0].grantId, collectiveGrant.id);
  assertEquals(decisions[0].via, "collective:blaze-commerce");

  const listing = createMockSocket();
  setConnectionCollectives(listing, ["jayr", "blaze-commerce"], []);
  await handleAccessCanI(listing, ctx, "req-2", {}, member);
  const listed = JSON.parse(listing.sent[0]).payload.decisions;
  assertEquals(
    [...new Set(listed.map((d: { grantId: string }) => d.grantId))],
    [collectiveGrant.id],
  );

  const outsider = createMockSocket();
  setConnectionCollectives(outsider, ["someone-else"], []);
  await handleAccessCanI(outsider, ctx, "req-3", {
    action: "read",
    resource: "workflow:plugin-health",
  }, { kind: "user", id: "outsider" });
  assertEquals(JSON.parse(outsider.sent[0]).payload.decisions, []);
});

function reloadUsernameResolver(table: Record<string, string>) {
  const requests: UsernameResolutionRequest[] = [];
  const resolver: GrantUsernameResolver = {
    resolve(request) {
      requests.push(request);
      return Promise.resolve(
        new Map<string, UsernameLookup>(
          request.names.map((name) => [
            name,
            Object.hasOwn(table, name)
              ? { status: "resolved", sub: table[name] }
              : { status: "unresolved", message: "not found on the provider" },
          ]),
        ),
      );
    },
  };
  return { resolver, requests };
}

async function withUsernameGrantRepo(
  subject: string,
  fn: (ctx: ConnectionContext, repoDir: string) => Promise<void>,
): Promise<void> {
  await withTempDir(async (dir) => {
    const repoDir = join(dir, "repo");
    await ensureDir(join(repoDir, "grants"));
    await Deno.writeTextFile(
      join(repoDir, "grants", "team.yaml"),
      `grants:
  - subject: "${subject}"
    effect: deny
    actions: [run]
    resource: "workflow:*"
`,
    );
    const ctx: ConnectionContext = {
      ...createReloadCtx(undefined),
      repoDir,
      repoContext: createRepositoryContext({ repoDir }),
      resolvedUserNames: {},
    };
    await fn(ctx, repoDir);
  });
}

Deno.test("handleAccessReload: resolves a username subject and records its display name", async () => {
  await withUsernameGrantRepo("username:alice", async (ctx) => {
    const { resolver, requests } = reloadUsernameResolver({ alice: "sub-a" });
    ctx.grantUsernameResolver = resolver;
    const socket = createMockSocket();
    await handleAccessReload(socket, ctx, "req-1", null);
    const response = JSON.parse(socket.sent[0]);
    assertEquals(response.payload.success, true);
    assertEquals(requests, [{ names: ["alice"], complete: true }]);
    assertEquals(ctx.resolvedUserNames, { "sub-a": "alice" });
    const stored = await createFileGrantStore(
      ctx.repoContext.definitionRepo,
      ctx.repoContext.definitionRepo,
      ctx.repoContext.unifiedDataRepo,
    ).queryFileGrants();
    assertEquals(
      [...stored.values()].map((g) => g.grant.subject),
      [{ kind: "user", name: "sub-a" }],
    );
  });
});

Deno.test("handleAccessReload: an unresolved username fails the reload and writes nothing", async () => {
  await withUsernameGrantRepo("username:mallory", async (ctx) => {
    ctx.grantUsernameResolver = reloadUsernameResolver({}).resolver;
    const socket = createMockSocket();
    await handleAccessReload(socket, ctx, "req-1", null);
    const response = JSON.parse(socket.sent[0]);
    assertEquals(response.payload.success, false);
    assertStringIncludes(
      response.payload.errors.join("\n"),
      'team.yaml: Subject "username:mallory": not found on the provider',
    );
    const stored = await createFileGrantStore(
      ctx.repoContext.definitionRepo,
      ctx.repoContext.definitionRepo,
      ctx.repoContext.unifiedDataRepo,
    ).queryFileGrants();
    assertEquals(stored.size, 0);
  });
});

Deno.test("handleAccessReload: without a resolver a username subject is rejected", async () => {
  await withUsernameGrantRepo("username:alice", async (ctx) => {
    const socket = createMockSocket();
    await handleAccessReload(socket, ctx, "req-1", null);
    const response = JSON.parse(socket.sent[0]);
    assertEquals(response.payload.success, false);
    assertStringIncludes(
      response.payload.errors.join("\n"),
      "username subjects are not resolved here",
    );
  });
});

function serverTokenRecord(
  name: string,
  principalId: string,
  principalEmail: string,
) {
  return {
    attributes: {
      name,
      state: "active",
      principalId,
      principalEmail,
      createdAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2099-01-01T00:00:00.000Z",
      vaultName: "_token-secrets",
      secretKey: `server-token-${name}`,
    },
  };
}

async function listGrantDisplayNames(
  grants: Grant[],
  tokens: ReturnType<typeof serverTokenRecord>[],
  resolvedUserNames?: Record<string, string>,
): Promise<Record<string, string> | undefined> {
  const { service } = createMockDecisionService();
  const ctx = createCtx(service, "none");
  ctx.repoContext = {
    unifiedDataRepo: {
      findAllForType(type: { normalized: string }) {
        if (type.normalized !== GRANT_MODEL_TYPE.normalized) {
          return Promise.resolve([]);
        }
        return Promise.resolve(grants.map((grant) => ({
          data: {
            name: grant.id,
            isRenamed: false,
            isDeleted: false,
            tags: {},
          },
          modelType: GRANT_MODEL_TYPE,
          modelId: grant.id,
        })));
      },
      getContent(_type: unknown, modelId: string) {
        const grant = grants.find((g) => g.id === modelId);
        return Promise.resolve(
          grant ? new TextEncoder().encode(JSON.stringify(grant)) : null,
        );
      },
    },
    dataQueryService: { query: () => Promise.resolve(tokens) },
  } as unknown as ConnectionContext["repoContext"];
  if (resolvedUserNames) ctx.resolvedUserNames = resolvedUserNames;
  const socket = createMockSocket();
  await handleAccessGrantList(socket, ctx, "req-1", null);
  const response = JSON.parse(socket.sent[0]);
  assertEquals(response.type, "access.grant.list");
  assertEquals(response.payload.grants.length, grants.length);
  return response.payload.subjectDisplayNames;
}

Deno.test("handleAccessGrantList: a token minted without --email gives no display name", async () => {
  const displayNames = await listGrantDisplayNames(
    [makeGrant({ subject: { kind: "user", name: "member" } })],
    [serverTokenRecord("member", "user:member", "user:member")],
  );
  assertEquals(displayNames, undefined);
});

Deno.test("handleAccessGrantList: a principalEmail equal to the bare sub gives no display name", async () => {
  const displayNames = await listGrantDisplayNames(
    [makeGrant({ subject: { kind: "user", name: "member" } })],
    [serverTokenRecord("member", "user:member", "member")],
  );
  assertEquals(displayNames, undefined);
});

Deno.test("handleAccessGrantList: a token's real email names its subject", async () => {
  const displayNames = await listGrantDisplayNames(
    [makeGrant({ subject: { kind: "user", name: "alice" } })],
    [serverTokenRecord("alice", "user:alice", "alice@example.com")],
  );
  assertEquals(displayNames, { alice: "alice@example.com" });
});

Deno.test("handleAccessGrantList: a real email wins over a defaulted one for the same sub, in either order", async () => {
  const defaulted = serverTokenRecord("a-cli", "user:member", "user:member");
  const real = serverTokenRecord("b-laptop", "user:member", "m@example.com");
  for (const tokens of [[defaulted, real], [real, defaulted]]) {
    const displayNames = await listGrantDisplayNames(
      [makeGrant({ subject: { kind: "user", name: "member" } })],
      tokens,
    );
    assertEquals(displayNames, { member: "m@example.com" });
  }
});

Deno.test("handleAccessGrantList: a resolved username wins over a token's email", async () => {
  const displayNames = await listGrantDisplayNames(
    [makeGrant({ subject: { kind: "user", name: "699e486007f7" } })],
    [serverTokenRecord("paul", "user:699e486007f7", "paul@example.com")],
    { "699e486007f7": "stack72" },
  );
  assertEquals(displayNames, { "699e486007f7": "stack72" });
});

Deno.test("handleAccessGrantList: a grant record the datastore cannot materialise is left out, and the rest are listed (swamp-club#3617)", async () => {
  const readable = makeGrant();
  const torn = makeGrant();
  const { service } = createMockDecisionService();
  const ctx = createCtx(service, "none");
  ctx.repoContext = {
    unifiedDataRepo: {
      findAllForType(type: { normalized: string }) {
        if (type.normalized !== GRANT_MODEL_TYPE.normalized) {
          return Promise.resolve([]);
        }
        return Promise.resolve([torn, readable].map((grant) => ({
          data: {
            name: grant.id,
            isRenamed: false,
            isDeleted: false,
            tags: {},
          },
          modelType: GRANT_MODEL_TYPE,
          modelId: grant.id,
        })));
      },
      getContent(_type: unknown, modelId: string) {
        if (modelId === torn.id) {
          return Promise.reject(
            new UserError("unreadable", UNREADABLE_CONTENT_CODE),
          );
        }
        return Promise.resolve(
          new TextEncoder().encode(JSON.stringify(readable)),
        );
      },
    },
    dataQueryService: { query: () => Promise.resolve([]) },
  } as unknown as ConnectionContext["repoContext"];
  const socket = createMockSocket();
  await handleAccessGrantList(socket, ctx, "req-1", null);
  const response = JSON.parse(socket.sent[0]);
  assertEquals(response.type, "access.grant.list");
  assertEquals(
    response.payload.grants.map((grant: Grant) => grant.id),
    [readable.id],
  );
});

function denyingService(): AccessDecisionService {
  const deny = {
    effect: "deny" as const,
    grantId: "deny-all",
    subject: { kind: "user" as const, name: "*" },
  };
  return {
    decide: () => deny,
    explain: () => [],
    hasAnyGrantForKind: () => true,
    decideAll: () => deny,
  };
}

function delegationRecord(
  overrides: Partial<DelegationRecord> = {},
): DelegationRecord {
  const hash = (c: string) => `sha256:${c.repeat(64)}`;
  return {
    id: crypto.randomUUID(),
    integrationId: "slack-bot",
    external: {
      platform: "slack",
      teamId: "T1",
      userId: "U1",
      display: "Adam",
      workspace: "Acme",
    },
    ceiling: { version: 1, ceiling: [] },
    ceilingDigest: "sha256:digest",
    phase: "issued",
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    redeemHash: hash("a"),
    club: {
      requestId: "req-1",
      digest: "club-digest",
      consentExpiresAt: new Date(0).toISOString(),
      pollIntervalSeconds: 5,
      linkId: "link-1",
      endState: "none",
      endAttempts: 0,
    },
    consentedAt: new Date(0).toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    tokens: {
      accessHash: hash("b"),
      accessExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      refreshHash: hash("c"),
      generation: 1,
    },
    ...overrides,
  };
}

function fakeDelegationStore(current: DelegationRecord | null) {
  const writes: DelegationRecord[] = [];
  const store = {
    transition: async <T>(
      _id: string,
      change: (
        record: DelegationRecord | null,
      ) => Promise<{ write: DelegationRecord | null; value: T }>,
    ): Promise<T> => {
      const result = await change(current);
      if (result.write !== null) writes.push(result.write);
      return result.value;
    },
  } as unknown as DelegationStore;
  return { store, writes };
}

const ADMIN: Principal = { kind: "user", id: "admin" };

Deno.test("handleAccessDelegationList and handleAccessDelegationEnd: a caller who is not an admin is refused, and nothing is ended", async () => {
  const ctx = createCtx(denyingService());
  const { store, writes } = fakeDelegationStore(delegationRecord());
  ctx.delegationStore = store;
  const listCaller = createMockSocket();
  await handleAccessDelegationList(
    listCaller,
    ctx,
    "req-1",
    {},
    new AbortController(),
    { kind: "user", id: "bob" },
  );
  assertEquals(JSON.parse(listCaller.sent[0]).error.code, "unauthorized");

  const endCaller = createMockSocket();
  await handleAccessDelegationEnd(
    endCaller,
    ctx,
    "req-2",
    { id: crypto.randomUUID() },
    { kind: "user", id: "bob" },
  );
  assertEquals(JSON.parse(endCaller.sent[0]).error.code, "unauthorized");
  assertEquals(writes, []);
});

Deno.test("handleAccessDelegationEnd: ends through the delegation store as the operator, audits it, and answers the view with no hash", async () => {
  const record = delegationRecord();
  const ctx = createCtx(createMockDecisionService().service);
  const { store, writes } = fakeDelegationStore(record);
  const audited: DelegationAuditRecord[] = [];
  ctx.delegationStore = store;
  ctx.delegationAudit = (event) => audited.push(event);
  const caller = createMockSocket();

  await handleAccessDelegationEnd(
    caller,
    ctx,
    "req-1",
    { id: record.id },
    ADMIN,
  );

  assertEquals(writes.length, 1);
  assertEquals(writes[0].phase, "ended");
  assertEquals(writes[0].ended?.cause, "operator");
  assertEquals(audited.map((e) => [e.action, e.outcome]), [[
    "ended",
    "operator",
  ]]);
  const reply = JSON.parse(caller.sent[0]);
  assertEquals(reply.type, "access.delegation.end");
  assertEquals(reply.payload.data.alreadyEnded, false);
  assertEquals(reply.payload.data.delegation.state, "ended");
  assertEquals(reply.payload.data.delegation.club.endState, "pending");
  for (
    const hash of [
      record.redeemHash,
      record.tokens!.accessHash,
      record.tokens!.refreshHash,
    ]
  ) {
    assert(!caller.sent[0].includes(hash), caller.sent[0]);
  }
});

Deno.test("handleAccessDelegationEnd: an ended delegation is answered as already ended, with nothing written", async () => {
  const record = delegationRecord({
    phase: "ended",
    tokens: undefined,
    ended: { cause: "refresh_reuse", at: new Date(0).toISOString() },
  });
  const ctx = createCtx(createMockDecisionService().service);
  const { store, writes } = fakeDelegationStore(record);
  ctx.delegationStore = store;
  const caller = createMockSocket();

  await handleAccessDelegationEnd(
    caller,
    ctx,
    "req-1",
    { id: record.id },
    ADMIN,
  );

  assertEquals(writes, []);
  assertEquals(JSON.parse(caller.sent[0]).payload.data.alreadyEnded, true);
});

Deno.test("handleAccessDelegationEnd: an unknown id, and a node with no delegation store, are errors", async () => {
  const ctx = createCtx(createMockDecisionService().service);
  const unavailable = createMockSocket();
  await handleAccessDelegationEnd(
    unavailable,
    ctx,
    "req-1",
    { id: crypto.randomUUID() },
    ADMIN,
  );
  assertEquals(
    JSON.parse(unavailable.sent[0]).error.code,
    "delegations_unavailable",
  );

  ctx.delegationStore = fakeDelegationStore(null).store;
  const missing = createMockSocket();
  await handleAccessDelegationEnd(
    missing,
    ctx,
    "req-2",
    { id: crypto.randomUUID() },
    ADMIN,
  );
  assertEquals(JSON.parse(missing.sent[0]).error.code, "delegation_not_found");
});

function tokenListCtx(grants: Grant[]): ConnectionContext {
  const ctx = createPolicyCtx(grants, true);
  return {
    ...ctx,
    repoContext: {
      dataQueryService: { query: () => Promise.resolve([]) },
      unifiedDataRepo: { namespace: "" },
    } as unknown as ConnectionContext["repoContext"],
  };
}

async function tokenListReply(
  grants: Grant[],
  principal: Principal,
): Promise<{ type?: string; error?: { code: string; message: string } }> {
  const socket = createMockSocket();
  await handleAccessTokenList(
    socket,
    tokenListCtx(grants),
    "req-1",
    new AbortController(),
    principal,
  );
  return JSON.parse(socket.sent[0]);
}

const MONITOR: Principal = { kind: "user", id: "monitor" };
const readTokens = makeGrant({
  subject: { kind: "user", name: "monitor" },
  actions: ["read"],
  resource: { kind: "access", pattern: "token" },
});
const adminAll = makeGrant({
  subject: { kind: "user", name: "admin" },
  actions: ["admin"],
  resource: { kind: "access", pattern: "*" },
});

Deno.test("handleAccessTokenList: read on access:token lists token metadata without admin", async () => {
  const reply = await tokenListReply([readTokens], MONITOR);
  assertEquals(reply.type, "access.token.list");
});

Deno.test("handleAccessTokenList: an access:* admin still lists tokens", async () => {
  const reply = await tokenListReply([adminAll], ADMIN);
  assertEquals(reply.type, "access.token.list");
});

Deno.test("handleAccessTokenList: a caller with no grant is refused, naming read on access:token", async () => {
  const reply = await tokenListReply([adminAll], MONITOR);
  assertEquals(reply.error?.code, "unauthorized");
  assertStringIncludes(reply.error?.message ?? "", "access:token");
});

Deno.test("handleAccessTokenList: an explicit deny on access:token beats an access:* admin", async () => {
  const deny = makeGrant({
    subject: { kind: "user", name: "admin" },
    effect: "deny",
    actions: ["read"],
    resource: { kind: "access", pattern: "token" },
  });
  const reply = await tokenListReply([adminAll, deny], ADMIN);
  assertEquals(reply.error?.code, "unauthorized");
});

Deno.test("handleAccessTokenReveal: read on access:token does not reveal a token", async () => {
  const socket = createMockSocket();
  await handleAccessTokenReveal(
    socket,
    tokenListCtx([readTokens]),
    "req-1",
    { name: "ci" },
    new AbortController(),
    MONITOR,
  );
  assertEquals(JSON.parse(socket.sent[0]).error.code, "unauthorized");
});

const ADMIN_ON_ACCESS = makeGrant({
  actions: ["admin"],
  resource: { kind: "access", pattern: "*" },
});

Deno.test("handleAccessCanI: a request no grant decides reports the admin fallback for an access:* admin", async () => {
  const socket = createMockSocket();
  const ctx = createPolicyCtx([ADMIN_ON_ACCESS], true);

  await handleAccessCanI(
    socket,
    ctx,
    "req-1",
    { action: "run", resource: "workflow:@acme/deploy" },
    RESUMER,
  );

  const payload = JSON.parse(socket.sent[0]).payload;
  assertEquals(payload.decisions.length, 1);
  assertEquals(payload.decisions[0].effect, "allow");
  assertEquals(payload.decisions[0].grantId, ADMIN_ON_ACCESS.id);
  assertEquals(payload.decisions[0].adminFallback, true);
});

Deno.test("handleAccessCanI: a listing carries adminFallback only for an access:* admin", async () => {
  const admin = createMockSocket();
  await handleAccessCanI(
    admin,
    createPolicyCtx([ADMIN_ON_ACCESS], true),
    "req-1",
    {},
    RESUMER,
  );
  assertEquals(JSON.parse(admin.sent[0]).payload.adminFallback, true);

  const plain = createMockSocket();
  await handleAccessCanI(
    plain,
    createPolicyCtx([makeGrant()], true),
    "req-2",
    {},
    RESUMER,
  );
  assertEquals("adminFallback" in JSON.parse(plain.sent[0]).payload, false);
});

Deno.test("handleAccessCheck: reports the admin fallback for a subject holding admin on access:*", async () => {
  const socket = createMockSocket();
  const ctx = createPolicyCtx([ADMIN_ON_ACCESS], true);

  await handleAccessCheck(socket, ctx, "req-1", {
    subject: "user:resumer",
    action: "run",
    resource: "workflow:@acme/deploy",
  }, RESUMER);

  const decisions = JSON.parse(socket.sent[0]).payload.decisions;
  assertEquals(decisions.length, 1);
  assertEquals(decisions[0].adminFallback, true);
  assertEquals(
    AccessCheckReplySchema.parse(JSON.parse(socket.sent[0]).payload)
      .decisions[0].adminFallback,
    true,
  );
});

Deno.test("verdictOf: the first decision decides, and only an open deny makes a yes uncertain", () => {
  const of = (effect: "allow" | "deny", open = false) => ({
    effect,
    grantId: "g",
    subject: { kind: "user" as const, name: "alice" },
    ...(open ? { dependsOn: ["inputs"] } : {}),
  });
  assertEquals(verdictOf([]), "no");
  assertEquals(verdictOf([of("deny"), of("allow")]), "no");
  assertEquals(verdictOf([of("deny", true)]), "no");
  assertEquals(verdictOf([of("allow")]), "yes");
  assertEquals(verdictOf([of("allow"), of("allow", true)]), "yes");
  assertEquals(verdictOf([of("allow", true)]), "depends");
  assertEquals(verdictOf([of("allow"), of("deny", true)]), "depends");
});
