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

import { assert, assertEquals, assertExists } from "@std/assert";
import { ensureDir } from "@std/fs";
import { isAbsolute, join } from "@std/path";
import { stringify as stringifyYaml } from "@std/yaml";
import {
  buildMarkDirtyHook,
  cacheRelativeMarkPath,
} from "../src/cli/repo_context.ts";
import type { ServeAuthConfig } from "../src/domain/access/serve_auth_config.ts";
import type {
  DatastoreSyncOptions,
  DatastoreSyncService,
} from "../src/domain/datastore/datastore_sync_service.ts";
import { findDefinitionByIdOrName } from "../src/domain/models/model_lookup.ts";
import { TOKEN_SECRETS_VAULT_NAME } from "../src/domain/vaults/control_plane_vault_provider.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { swampPath } from "../src/infrastructure/persistence/paths.ts";
import { createRepositoryContext } from "../src/infrastructure/persistence/repository_factory.ts";
import {
  createDeviceAuthDeps,
  type DeviceAuthDeps,
  handleDeviceAuth,
} from "../src/serve/device_auth_handler.ts";
import { traceHttpRequests } from "../src/serve/http_request_span.ts";
import { readServerTokenRecord } from "../src/serve/token_auth.ts";
import {
  serverTokenSecretFingerprint,
  verifyServerTokenSecret,
} from "../src/domain/models/access/server_token_model.ts";
import { createSyncGate } from "../src/serve/sync_gate.ts";
import { getTracer, withSpan } from "../src/infrastructure/tracing/mod.ts";
import {
  findSpan,
  isChildOf,
  withCapturedSpans,
} from "../src/infrastructure/tracing/span_test_helpers.ts";
import { withUnscopedWriteGuard } from "./unscoped_write_guard.ts";

await initializeLogging({});

const AUTH_CONFIG: ServeAuthConfig & { oauthClientId: string } = {
  mode: "oauth",
  admins: ["user:admin"],
  allowedCollectives: ["team-a"],
  allowedUsers: ["user-1"],
  oauthProvider: "https://auth.example.com",
  oauthClientId: "test-client-id",
  groupsField: "collectives",
  restrictedModelTypes: [],
  restrictedCommands: [],
  approveRequiresExplicitGrant: false,
  signalRequiresExplicitGrant: false,
  tagRequiresExplicitGrant: false,
  stepsRequireExplicitGrant: false,
};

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

// A repo-local vault resolves _token-secrets without registering a
// process-global provider.
async function writeTokenSecretsVault(dir: string): Promise<void> {
  const vaultDir = join(dir, "vaults", TOKEN_SECRETS_VAULT_NAME);
  await ensureDir(vaultDir);
  await Deno.writeTextFile(
    join(vaultDir, "token-secrets-id.yaml"),
    stringifyYaml({
      id: "token-secrets-id",
      name: TOKEN_SECRETS_VAULT_NAME,
      type: "mock",
      config: {},
      createdAt: new Date().toISOString(),
    }),
  );
}

type MarkEvent = { kind: "mark"; relPath?: string };
type SyncEvent = MarkEvent | { kind: "push"; options: DatastoreSyncOptions };

function createRecordingSyncService(): {
  service: DatastoreSyncService;
  events: SyncEvent[];
} {
  const events: SyncEvent[] = [];
  const service: DatastoreSyncService = {
    pullChanged(_options?: DatastoreSyncOptions): Promise<number | void> {
      return Promise.resolve(0);
    },
    pushChanged(options?: DatastoreSyncOptions): Promise<number | void> {
      events.push({ kind: "push", options: options ?? {} });
      return Promise.resolve(0);
    },
    markDirty(options?: DatastoreSyncOptions): Promise<void> {
      events.push({ kind: "mark", relPath: options?.relPath });
      return Promise.resolve();
    },
  };
  return { service, events };
}

Deno.test("createDeviceAuthDeps: mintServerToken sends only per-path markDirty before pushChanged (swamp-club#2408)", async () => {
  await withTempDir(async (dir) => {
    await writeTokenSecretsVault(dir);

    const { service, events } = createRecordingSyncService();
    const repoContext = createRepositoryContext({
      repoDir: dir,
      enableIndexing: false,
      namespace: "infra",
      markDirty: buildMarkDirtyHook(service, swampPath(dir), dir),
    });
    try {
      const deps = createDeviceAuthDeps(
        AUTH_CONFIG,
        "test-client-secret",
        dir,
        repoContext,
        undefined,
        service,
        "infra",
      );

      // the mint's writes stage into a root unit, not through signalChange's
      // fallback
      const token = await withUnscopedWriteGuard(() =>
        deps.mintServerToken(
          "user:user-1",
          "user@example.com",
          ["team-a"],
          [],
          dir,
          repoContext,
        )
      );
      const tokenName = token.split(".")[0];

      const pushes = events.filter((
        e,
      ): e is Exclude<SyncEvent, MarkEvent> => e.kind === "push");
      assertEquals(
        pushes.map((e) => ({ kind: e.kind, namespace: e.options?.namespace })),
        [{ kind: "push", namespace: "infra" }],
      );
      assert(
        pushes[0].options?.signal instanceof AbortSignal,
        "the push runs under the sync deadline",
      );
      assertEquals(
        events.at(-1)?.kind,
        "push",
        "every mark must come before the push",
      );

      const marks = events.filter((e): e is MarkEvent => e.kind === "mark");
      // A bare markDirty() sets bulkInvalidated in the datastore extension,
      // which turns the push into a walk of the whole cache.
      assertEquals(
        marks.filter((m) => m.relPath === undefined),
        [],
        "mint must not call bare markDirty()",
      );
      const relPaths = marks.map((m) => m.relPath!);
      for (const relPath of relPaths) {
        assert(
          !isAbsolute(relPath) && !relPath.includes("\\"),
          `expected a cache-relative forward-slash path, got ${relPath}`,
        );
      }
      assert(
        relPaths.some((p) => p.startsWith("auto-definitions/")),
        `expected a per-path mark for the token definition, got ${relPaths}`,
      );
      assert(
        relPaths.some((p) => p.endsWith("/token-main")),
        `expected a per-path mark for the token data, got ${relPaths}`,
      );

      assertExists(
        await findDefinitionByIdOrName(repoContext.definitionRepo, tokenName),
      );
    } finally {
      repoContext.catalogStore.close();
    }
  });
});

// Models an ungated push (post-run, post-resume) landing right after each
// mark. The repositories mark a path before writing it, so that push finds
// the path absent under the cache root, takes it as a delete and clears the
// mark. Only marks made after the write survive to the mint's own push.
function createRacingSyncService(cacheRoot: string): {
  service: DatastoreSyncService;
  dirtyAtPush: string[];
} {
  const dirty = new Set<string>();
  const dirtyAtPush: string[] = [];
  const service: DatastoreSyncService = {
    pullChanged(_options?: DatastoreSyncOptions): Promise<number | void> {
      return Promise.resolve(0);
    },
    pushChanged(_options?: DatastoreSyncOptions): Promise<number | void> {
      dirtyAtPush.push(...dirty);
      dirty.clear();
      return Promise.resolve(0);
    },
    async markDirty(options?: DatastoreSyncOptions): Promise<void> {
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
  return { service, dirtyAtPush };
}

Deno.test("createDeviceAuthDeps: mintServerToken re-marks the token paths after writing them, so a concurrent push cannot drop them (swamp-club#2408)", async () => {
  await withTempDir(async (dir) => {
    await writeTokenSecretsVault(dir);

    const cacheRoot = swampPath(dir);
    const { service, dirtyAtPush } = createRacingSyncService(cacheRoot);
    const repoContext = createRepositoryContext({
      repoDir: dir,
      enableIndexing: false,
      markDirty: buildMarkDirtyHook(service, cacheRoot, dir),
    });
    try {
      const deps = createDeviceAuthDeps(
        AUTH_CONFIG,
        "test-client-secret",
        dir,
        repoContext,
        undefined,
        service,
      );

      await deps.mintServerToken(
        "user:user-1",
        "user@example.com",
        ["team-a"],
        [],
        dir,
        repoContext,
      );

      assert(
        dirtyAtPush.some((p) => p.startsWith("auto-definitions/")),
        `token definition must still be marked when the mint pushes, got ${dirtyAtPush}`,
      );
      assert(
        dirtyAtPush.some((p) => p.endsWith("/token-main")),
        `token data must still be marked when the mint pushes, got ${dirtyAtPush}`,
      );
    } finally {
      repoContext.catalogStore.close();
    }
  });
});

function createSpanningSyncService(): DatastoreSyncService {
  return {
    pullChanged(_options?: DatastoreSyncOptions): Promise<number | void> {
      return Promise.resolve(0);
    },
    pushChanged(_options?: DatastoreSyncOptions): Promise<number | void> {
      return getTracer().startActiveSpan("gcs-datastore push", (span) => {
        span.end();
        return Promise.resolve(0);
      });
    },
    markDirty(_options?: DatastoreSyncOptions): Promise<void> {
      return Promise.resolve();
    },
  };
}

Deno.test("serve login: POST /auth/device/token traces as one tree with the datastore push inside the mint (swamp-club#2417)", async () => {
  await withTempDir(async (dir) => {
    await writeTokenSecretsVault(dir);

    const service = createSpanningSyncService();
    const repoContext = createRepositoryContext({
      repoDir: dir,
      enableIndexing: false,
      namespace: "infra",
      markDirty: buildMarkDirtyHook(service, swampPath(dir), dir),
    });
    try {
      const deps: DeviceAuthDeps = {
        ...createDeviceAuthDeps(
          AUTH_CONFIG,
          "test-client-secret",
          dir,
          repoContext,
          undefined,
          service,
          "infra",
          createSyncGate(),
        ),
        pollForToken: () =>
          Promise.resolve({ accessToken: "access-token", tokenType: "Bearer" }),
        getUserInfo: () =>
          Promise.resolve({
            sub: "user-1",
            email: "user@example.com",
            name: "User One",
            collectives: ["team-a"],
            groups: [],
          }),
      };
      const handler = traceHttpRequests(async (req) =>
        (await handleDeviceAuth(req, deps)) ??
          new Response("Not found", { status: 404 })
      );
      const info = {
        remoteAddr: { transport: "tcp", hostname: "127.0.0.1", port: 1 },
        completed: Promise.resolve(),
      } as unknown as Deno.ServeHandlerInfo<Deno.NetAddr>;

      await withCapturedSpans(async (spans) => {
        // serve runs inside the swamp.cli span, which never ends; the
        // request must still start its own trace.
        const response = await withSpan(
          "swamp.cli",
          {},
          () =>
            Promise.resolve(handler(
              new Request("http://localhost/auth/device/token", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ deviceCode: "dev-code" }),
              }),
              info,
            )),
        );
        assertEquals(response.status, 200);

        const request = findSpan(spans, "POST /auth/device/token");
        assertEquals(request.parentSpanId, undefined);
        assertEquals(request.attributes["http.response.status_code"], 200);

        const mint = findSpan(spans, "swamp.serve.auth.mint");
        const push = findSpan(spans, "swamp.serve.auth.mint.push");
        const datastorePush = findSpan(spans, "gcs-datastore push");
        assert(isChildOf(mint, request), "mint must be under the request");
        assert(isChildOf(push, mint), "mint.push must be under the mint");
        assert(
          isChildOf(datastorePush, push),
          "the datastore push must not be a root span",
        );
        for (
          const name of [
            "swamp.serve.auth.poll_token",
            "swamp.serve.auth.userinfo",
            "swamp.serve.auth.store_access_token",
          ]
        ) {
          assert(isChildOf(findSpan(spans, name), request), name);
        }
        for (
          const name of [
            "swamp.serve.sync_gate.wait",
            "swamp.serve.auth.mint.vault_put",
            "swamp.serve.auth.mint.definition_save",
            "swamp.serve.auth.mint.token_write",
            "swamp.serve.auth.mint.verify",
          ]
        ) {
          assert(isChildOf(findSpan(spans, name), mint), name);
        }

        const traceIds = new Set(
          spans
            .filter((s) => s.name !== "swamp.cli")
            .map((s) => s.spanContext().traceId),
        );
        assertEquals(traceIds.size, 1, "the whole login must be one trace");
      });
    } finally {
      repoContext.catalogStore.close();
    }
  });
});

Deno.test("createDeviceAuthDeps: mintServerToken records the fingerprint of the secret it issued (swamp-club#2482)", async () => {
  await withTempDir(async (dir) => {
    await writeTokenSecretsVault(dir);

    const repoContext = createRepositoryContext({
      repoDir: dir,
      enableIndexing: false,
    });
    try {
      const deps = createDeviceAuthDeps(
        AUTH_CONFIG,
        "test-client-secret",
        dir,
        repoContext,
      );

      const token = await deps.mintServerToken(
        "user:user-1",
        "user@example.com",
        ["team-a"],
        [],
        dir,
        repoContext,
      );
      const [tokenName, secret] = token.split(".");

      const record = await readServerTokenRecord(repoContext, tokenName);
      assertEquals(
        record.secretFingerprint,
        await serverTokenSecretFingerprint(secret),
      );
      await verifyServerTokenSecret(record, secret);
    } finally {
      repoContext.catalogStore.close();
    }
  });
});

Deno.test("createDeviceAuthDeps: mintServerToken records the OAuth login identity (swamp-club#3076)", async () => {
  await withTempDir(async (dir) => {
    await writeTokenSecretsVault(dir);

    const repoContext = createRepositoryContext({
      repoDir: dir,
      enableIndexing: false,
    });
    try {
      const deps = createDeviceAuthDeps(
        AUTH_CONFIG,
        "test-client-secret",
        dir,
        repoContext,
      );

      const withUsername = await deps.mintServerToken(
        "user:user-1",
        "user@example.com",
        [],
        [],
        dir,
        repoContext,
        "user-one",
      );
      assertEquals(
        (await readServerTokenRecord(
          repoContext,
          withUsername.split(".")[0],
        )).oauthIdentity,
        { email: "user@example.com", username: "user-one" },
      );

      const withoutUsername = await deps.mintServerToken(
        "user:user-2",
        "two@example.com",
        [],
        [],
        dir,
        repoContext,
      );
      assertEquals(
        (await readServerTokenRecord(
          repoContext,
          withoutUsername.split(".")[0],
        )).oauthIdentity,
        { email: "two@example.com" },
      );
    } finally {
      repoContext.catalogStore.close();
    }
  });
});

function createPathScopedSyncService(
  failScopedPush = false,
): { service: DatastoreSyncService; events: SyncEvent[] } {
  const recording = createRecordingSyncService();
  const service: DatastoreSyncService = {
    ...recording.service,
    capabilities: () => ({ pathScopedPush: true }),
    pushChanged(options?: DatastoreSyncOptions): Promise<number | void> {
      recording.events.push({ kind: "push", options: options ?? {} });
      if (failScopedPush && options?.relPaths) {
        return Promise.reject(new Error("scoped push refused"));
      }
      return Promise.resolve(1);
    },
  };
  return { service, events: recording.events };
}

function loginMintDeps(
  dir: string,
  repoContext: ReturnType<typeof createRepositoryContext>,
  service: DatastoreSyncService,
  syncGate: ReturnType<typeof createSyncGate> | undefined,
  toMarkPath: (absPath: string) => string | undefined,
): DeviceAuthDeps {
  return createDeviceAuthDeps(
    AUTH_CONFIG,
    "test-client-secret",
    dir,
    repoContext,
    undefined,
    service,
    "infra",
    syncGate,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { toMarkPath },
  );
}

function pushesOf(events: SyncEvent[]): DatastoreSyncOptions[] {
  return events.flatMap((e) => e.kind === "push" ? [e.options] : []);
}

Deno.test("createDeviceAuthDeps: with pathScopedPush a login mint pushes only its token's paths, alongside a run push and past a queued pull", async () => {
  await withTempDir(async (dir) => {
    await writeTokenSecretsVault(dir);
    const { service, events } = createPathScopedSyncService();
    const cacheRoot = swampPath(dir);
    const repoContext = createRepositoryContext({
      repoDir: dir,
      enableIndexing: false,
      namespace: "infra",
      markDirty: buildMarkDirtyHook(service, cacheRoot, dir),
    });
    const syncGate = createSyncGate();
    try {
      // a run push holds the gate shared and a poller pull queues behind it
      await syncGate.acquireShared();
      let pulled = false;
      const pull = syncGate.acquire().then(() => {
        pulled = true;
        syncGate.release();
      });
      const deps = loginMintDeps(
        dir,
        repoContext,
        service,
        syncGate,
        (abs) => cacheRelativeMarkPath(abs, cacheRoot, dir),
      );
      const token = await deps.mintServerToken(
        "user:user-1",
        "user@example.com",
        ["team-a"],
        [],
        dir,
        repoContext,
      );
      assertEquals(pulled, false, "the queued pull never overlaps the mint");

      const pushes = pushesOf(events);
      assertEquals(pushes.length, 1);
      assertEquals(pushes[0].namespace, "infra");
      const relPaths = [...(pushes[0].relPaths ?? [])];
      assertEquals(relPaths.length, 2);
      assert(relPaths.some((p) => p.startsWith("auto-definitions/")));
      assert(relPaths.some((p) => p.endsWith("/token-main")));
      const marked = events.flatMap((e) =>
        e.kind === "mark" && e.relPath ? [e.relPath] : []
      );
      for (const rel of relPaths) {
        assert(marked.includes(rel), `${rel} is pushed under its mark key`);
      }
      assertExists(
        await findDefinitionByIdOrName(
          repoContext.definitionRepo,
          token.split(".")[0],
        ),
      );

      syncGate.releaseShared();
      await pull;
    } finally {
      repoContext.catalogStore.close();
    }
  });
});

Deno.test("createDeviceAuthDeps: a login mint whose scoped push fails pushes the namespace under the exclusive gate instead", async () => {
  await withTempDir(async (dir) => {
    await writeTokenSecretsVault(dir);
    const { service, events } = createPathScopedSyncService(true);
    const cacheRoot = swampPath(dir);
    const repoContext = createRepositoryContext({
      repoDir: dir,
      enableIndexing: false,
      namespace: "infra",
      markDirty: buildMarkDirtyHook(service, cacheRoot, dir),
    });
    try {
      const deps = loginMintDeps(
        dir,
        repoContext,
        service,
        createSyncGate(),
        (abs) => cacheRelativeMarkPath(abs, cacheRoot, dir),
      );
      await deps.mintServerToken(
        "user:user-1",
        "user@example.com",
        ["team-a"],
        [],
        dir,
        repoContext,
      );
      const pushes = pushesOf(events);
      assertEquals(pushes.length, 2);
      assertEquals(pushes[0].relPaths?.length, 2);
      assertEquals(pushes[1].relPaths, undefined);
      assertEquals(pushes[1].namespace, "infra");
    } finally {
      repoContext.catalogStore.close();
    }
  });
});

Deno.test("createDeviceAuthDeps: a login mint whose paths have no mark key pushes the namespace, never a partial list", async () => {
  await withTempDir(async (dir) => {
    await writeTokenSecretsVault(dir);
    const { service, events } = createPathScopedSyncService();
    const repoContext = createRepositoryContext({
      repoDir: dir,
      enableIndexing: false,
      namespace: "infra",
      markDirty: buildMarkDirtyHook(service, swampPath(dir), dir),
    });
    try {
      let calls = 0;
      const deps = loginMintDeps(
        dir,
        repoContext,
        service,
        createSyncGate(),
        (_abs) => calls++ === 0 ? "auto-definitions/x.yaml" : undefined,
      );
      await deps.mintServerToken(
        "user:user-1",
        "user@example.com",
        ["team-a"],
        [],
        dir,
        repoContext,
      );
      const pushes = pushesOf(events);
      assertEquals(pushes.length, 1);
      assertEquals(pushes[0].relPaths, undefined);
    } finally {
      repoContext.catalogStore.close();
    }
  });
});

Deno.test("createDeviceAuthDeps: without pathScopedPush a login mint pushes the namespace as before", async () => {
  await withTempDir(async (dir) => {
    await writeTokenSecretsVault(dir);
    const { service, events } = createRecordingSyncService();
    const cacheRoot = swampPath(dir);
    const repoContext = createRepositoryContext({
      repoDir: dir,
      enableIndexing: false,
      namespace: "infra",
      markDirty: buildMarkDirtyHook(service, cacheRoot, dir),
    });
    try {
      const deps = loginMintDeps(
        dir,
        repoContext,
        service,
        createSyncGate(),
        (abs) => cacheRelativeMarkPath(abs, cacheRoot, dir),
      );
      await deps.mintServerToken(
        "user:user-1",
        "user@example.com",
        ["team-a"],
        [],
        dir,
        repoContext,
      );
      const pushes = pushesOf(events);
      assertEquals(pushes.length, 1);
      assertEquals(pushes[0].relPaths, undefined);
    } finally {
      repoContext.catalogStore.close();
    }
  });
});
