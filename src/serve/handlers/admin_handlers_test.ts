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

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { hostname } from "node:os";
import { ensureDir } from "@std/fs";
import { dirname, join } from "@std/path";
import { stringify as stringifyYaml } from "@std/yaml";
import "../../domain/vaults/vault_types.ts";
import { buildMarkDirtyHook } from "../../cli/repo_context.ts";
import type { CustomDatastoreConfig } from "../../domain/datastore/datastore_config.ts";
import type { DatastoreSyncService } from "../../domain/datastore/datastore_sync_service.ts";
import { datastoreTypeRegistry } from "../../domain/datastore/datastore_type_registry.ts";
import { MockVaultProvider } from "../../domain/vaults/mock_vault_provider.ts";
import { VaultService } from "../../domain/vaults/vault_service.ts";
import { vaultTypeRegistry } from "../../domain/vaults/vault_type_registry.ts";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import { DefaultDatastorePathResolver } from "../../infrastructure/persistence/default_datastore_path_resolver.ts";
import { registerManagedConfig } from "../../infrastructure/persistence/paths.ts";
import { createRepositoryContext } from "../../infrastructure/persistence/repository_factory.ts";
import {
  assertPathArrayEquals,
  withMockedEnv,
} from "../../infrastructure/persistence/path_test_helpers.ts";
import { withMockedFetch } from "@swamp-club/swamp-testing";
import {
  signalChange,
  type UnscopedChange,
  useUnscopedChangeReporterForTesting,
} from "../../infrastructure/persistence/unit_of_work_scope.ts";
import type { ConnectionContext } from "./shared.ts";
import {
  DEFAULT_STALE_TTL_MS,
  type HeartbeatRecord,
  InstanceHeartbeatService,
} from "../instance_heartbeat.ts";
import type { ControlPlaneStore } from "../../domain/datastore/control_plane_store.ts";
import type { MergedServeOptions } from "../serve_config.ts";
import { ActiveRun } from "../../domain/models/active_run.ts";
import { WorkflowRun } from "../../domain/workflows/workflow_run.ts";
import type {
  WorkflowId,
  WorkflowRunId,
} from "../../domain/workflows/workflow_id.ts";
import { RunTrackerStore } from "../../infrastructure/persistence/run_tracker_store.ts";
import {
  collectClusterInstances,
  handleDoctorExtensions,
  handleDoctorWorkflows,
  handleExtensionInstall,
  handleExtensionList,
  handleExtensionPull,
  handleExtensionRm,
  handleExtensionUpdate,
  handleRunDoctor,
  handleServeReload,
  handleVaultMigrate,
  handleWorkerLeaseList,
  handleWorkerList,
  handleWorkerQueueList,
  handleWorkerTokenList,
  redactServeOptions,
  serveDatastoreSetupDeps,
  serveSetupExtensionInput,
} from "./admin_handlers.ts";
import { modelRegistry } from "../../domain/models/model.ts";
import { UserError } from "../../domain/errors.ts";

import type { Grant } from "../../domain/models/access/grant_model.ts";
import { GrantBasedAccessDecisionService } from "../../domain/access/grant_based_access_decision_service.ts";
import { PolicySnapshot } from "../../domain/access/policy_snapshot.ts";
import {
  createConditionEvaluator,
  type PolicySnapshotLoader,
} from "../../domain/access/policy_snapshot_loader.ts";
import type { Principal } from "../../domain/access/principal.ts";

await initializeLogging({});

function makeHeartbeat(
  id: string,
  heartbeatAt: string,
  address?: string,
): HeartbeatRecord {
  return {
    instanceId: id,
    hostname: "test-host",
    pid: 1000,
    startedAt: "2026-01-01T00:00:00.000Z",
    heartbeatAt,
    ...(address !== undefined ? { address } : {}),
  };
}

function makeStore(
  records: HeartbeatRecord[],
): ControlPlaneStore {
  const store = new Map<string, Uint8Array>();
  for (const r of records) {
    store.set(
      `heartbeats/${r.instanceId}`,
      new TextEncoder().encode(JSON.stringify(r)),
    );
  }
  return {
    put(key: string, data: Uint8Array) {
      store.set(key, data);
      return Promise.resolve();
    },
    get(key: string) {
      return Promise.resolve(store.get(key) ?? null);
    },
    delete(key: string) {
      store.delete(key);
      return Promise.resolve();
    },
    list(prefix: string) {
      return Promise.resolve(
        [...store.keys()].filter((k) => k.startsWith(prefix)),
      );
    },
  };
}

Deno.test("parseRecord: parses valid record with address", () => {
  const record = makeHeartbeat(
    "inst-1",
    "2026-01-01T00:01:00.000Z",
    "http://host-a:9090",
  );
  const data = new TextEncoder().encode(JSON.stringify(record));
  const parsed = InstanceHeartbeatService.parseRecord(data);
  assertEquals(parsed?.instanceId, "inst-1");
  assertEquals(parsed?.address, "http://host-a:9090");
});

Deno.test("parseRecord: rejects record with non-string address", () => {
  const raw = {
    instanceId: "inst-1",
    hostname: "host-a",
    pid: 1234,
    startedAt: "2026-01-01T00:00:00.000Z",
    heartbeatAt: "2026-01-01T00:01:00.000Z",
    address: 12345,
  };
  const data = new TextEncoder().encode(JSON.stringify(raw));
  assertEquals(InstanceHeartbeatService.parseRecord(data), null);
});

Deno.test("collectClusterInstances: healthy status for fresh heartbeat", async () => {
  const now = new Date().toISOString();
  const store = makeStore([makeHeartbeat("inst-1", now, "http://host:9090")]);
  const ac = new AbortController();

  const instances = await collectClusterInstances({
    controlPlaneStore: store,
    instanceId: "other-id",
    signal: ac.signal,
  });

  assertEquals(instances.length, 1);
  assertEquals(instances[0].status, "healthy");
  assertEquals(instances[0].address, "http://host:9090");
});

Deno.test("collectClusterInstances: degraded status near stale threshold", async () => {
  const staleTtlMs = 90_000;
  const degradedAge = staleTtlMs * 2 / 3 + 1000;
  const degradedTime = new Date(Date.now() - degradedAge).toISOString();
  const store = makeStore([makeHeartbeat("inst-1", degradedTime)]);
  const ac = new AbortController();

  const instances = await collectClusterInstances({
    controlPlaneStore: store,
    instanceId: "other-id",
    staleTtlMs,
    signal: ac.signal,
  });

  assertEquals(instances.length, 1);
  assertEquals(instances[0].status, "degraded");
});

Deno.test("collectClusterInstances: unreachable status past stale threshold", async () => {
  const staleTtlMs = 90_000;
  const staleTime = new Date(Date.now() - staleTtlMs - 5000).toISOString();
  const store = makeStore([makeHeartbeat("inst-1", staleTime)]);
  const ac = new AbortController();

  const instances = await collectClusterInstances({
    controlPlaneStore: store,
    instanceId: "other-id",
    staleTtlMs,
    signal: ac.signal,
  });

  assertEquals(instances.length, 1);
  assertEquals(instances[0].status, "unreachable");
});

Deno.test("collectClusterInstances: unreachable for invalid timestamp", async () => {
  const store = makeStore([makeHeartbeat("inst-1", "not-a-date")]);
  const ac = new AbortController();

  const instances = await collectClusterInstances({
    controlPlaneStore: store,
    instanceId: "other-id",
    signal: ac.signal,
  });

  assertEquals(instances.length, 1);
  assertEquals(instances[0].status, "unreachable");
});

Deno.test("collectClusterInstances: stopped status for a stopped record, however recent (swamp-club#3958)", async () => {
  const now = new Date().toISOString();
  const store = makeStore([{
    ...makeHeartbeat("inst-1", now),
    stoppedAt: now,
  }]);
  const ac = new AbortController();

  const instances = await collectClusterInstances({
    controlPlaneStore: store,
    instanceId: "other-id",
    signal: ac.signal,
  });

  assertEquals(instances.length, 1);
  assertEquals(instances[0].status, "stopped");
});

Deno.test("collectClusterInstances: standalone fallback when no heartbeats", async () => {
  const store = makeStore([]);
  const ac = new AbortController();

  const instances = await collectClusterInstances({
    controlPlaneStore: store,
    instanceId: "local-id",
    serveOptions: {
      port: 9090,
      host: "127.0.0.1",
    } as MergedServeOptions,
    signal: ac.signal,
  });

  assertEquals(instances.length, 1);
  assertEquals(instances[0].instanceId, "local-id");
  assertEquals(instances[0].status, "healthy");
  assertEquals(instances[0].address, "http://127.0.0.1:9090");
});

Deno.test("collectClusterInstances: standalone fallback derives https from TLS options", async () => {
  const store = makeStore([]);
  const ac = new AbortController();

  const instances = await collectClusterInstances({
    controlPlaneStore: store,
    instanceId: "local-id",
    serveOptions: {
      port: 443,
      host: "0.0.0.0",
      certFile: "/path/to/cert.pem",
      keyFile: "/path/to/key.pem",
    } as MergedServeOptions,
    signal: ac.signal,
  });

  assertEquals(instances.length, 1);
  assertEquals(instances[0].address, "https://0.0.0.0:443");
});

Deno.test("collectClusterInstances: standalone fallback reads empty TLS paths as http", async () => {
  const instances = await collectClusterInstances({
    controlPlaneStore: makeStore([]),
    instanceId: "local-id",
    serveOptions: {
      port: 41_000,
      host: "127.0.0.1",
      certFile: "",
      keyFile: "",
    } as MergedServeOptions,
    signal: new AbortController().signal,
  });
  assertEquals(instances[0].address, "http://127.0.0.1:41000");
});

Deno.test("collectClusterInstances: multiple instances with mixed status", async () => {
  const now = new Date();
  const healthy = makeHeartbeat("inst-1", now.toISOString(), "http://a:9090");
  const stale = makeHeartbeat(
    "inst-2",
    new Date(now.getTime() - DEFAULT_STALE_TTL_MS - 5000).toISOString(),
    "http://b:9090",
  );
  const store = makeStore([healthy, stale]);
  const ac = new AbortController();

  const instances = await collectClusterInstances({
    controlPlaneStore: store,
    instanceId: "inst-1",
    signal: ac.signal,
  });

  assertEquals(instances.length, 2);
  const inst1 = instances.find((i) => i.instanceId === "inst-1");
  const inst2 = instances.find((i) => i.instanceId === "inst-2");
  assertEquals(inst1?.status, "healthy");
  assertEquals(inst2?.status, "unreachable");
});

Deno.test("redactServeOptions: verifies webhook secrets are not exposed", () => {
  const opts = {
    port: 9090,
    host: "127.0.0.1",
    schedule: true,
    authMode: "none",
    grantReload: "manual",
    trustProxy: false,
    verifyOnEnroll: false,
    detachRuns: false,
    hotReload: false,
    enableInternalApi: false,
    remoteOnly: false,
    webhookConfigs: [{
      route: "/hook",
      workflow: "deploy",
      secret: "super-secret-value",
      scheme: "github",
    }],
  };
  const redacted = redactServeOptions(
    opts as unknown as MergedServeOptions,
  );
  const webhooks = redacted.webhooks as Array<Record<string, unknown>>;
  assertEquals(webhooks.length, 1);
  assertEquals(webhooks[0].route, "/hook");
  assertEquals(webhooks[0].workflow, "deploy");
  assertEquals(webhooks[0].scheme, "github");
  assertEquals(Object.hasOwn(webhooks[0], "secret"), false);
});

Deno.test("redactServeOptions: shows a source's name, type, workflow and key and nothing else of it", () => {
  const redacted = redactServeOptions({
    eventSourcesEnabled: true,
    eventSources: [{
      name: "orders",
      type: "@acme/kafka",
      config: { password: "zq" },
      signal: { workflow: "w", key: "k", filter: "zq", payload: { a: "zq" } },
    }],
  } as unknown as MergedServeOptions);
  assertEquals(redacted.eventSources, {
    enabled: true,
    sources: [{ name: "orders", type: "@acme/kafka", workflow: "w", key: "k" }],
  });
  assertEquals(JSON.stringify(redacted).includes("zq"), false);
});

Deno.test("redactServeOptions: reports the scheduled-run limit under scheduling", () => {
  const base = {
    port: 9090,
    host: "127.0.0.1",
    schedule: true,
    authMode: "none",
    grantReload: "manual",
    trustProxy: false,
    verifyOnEnroll: false,
    detachRuns: false,
    hotReload: false,
    enableInternalApi: false,
    remoteOnly: false,
  };
  assertEquals(
    redactServeOptions(base as unknown as MergedServeOptions).scheduling,
    { enabled: true, maxConcurrentScheduledRuns: null },
  );
  assertEquals(
    redactServeOptions(
      {
        ...base,
        maxConcurrentScheduledRuns: 3,
      } as unknown as MergedServeOptions,
    ).scheduling,
    { enabled: true, maxConcurrentScheduledRuns: 3 },
  );
});

Deno.test("redactServeOptions: reports the webhook run limit", () => {
  const base = {
    port: 9090,
    host: "127.0.0.1",
    schedule: false,
    authMode: "none",
    grantReload: "manual",
    trustProxy: false,
    verifyOnEnroll: false,
    detachRuns: false,
    hotReload: false,
    enableInternalApi: false,
    remoteOnly: false,
  };
  assertEquals(
    redactServeOptions(base as unknown as MergedServeOptions)
      .maxConcurrentWebhookRuns,
    null,
  );
  assertEquals(
    redactServeOptions(
      { ...base, maxConcurrentWebhookRuns: 5 } as unknown as MergedServeOptions,
    ).maxConcurrentWebhookRuns,
    5,
  );
});

Deno.test("redactServeOptions: reports min-workers, null when unset", () => {
  const base = {
    port: 9090,
    host: "0.0.0.0",
    authMode: "token",
    schedule: false,
    dashboard: false,
    trustProxy: false,
    verifyOnEnroll: false,
    detachRuns: false,
    hotReload: false,
    enableInternalApi: false,
    remoteOnly: true,
  };
  assertEquals(
    redactServeOptions(base as unknown as MergedServeOptions).minWorkers,
    null,
  );
  assertEquals(
    redactServeOptions(
      { ...base, minWorkers: 2 } as unknown as MergedServeOptions,
    ).minWorkers,
    2,
  );
});

Deno.test("redactServeOptions: reports the webhook routes directory", () => {
  const opts = {
    port: 9090,
    host: "0.0.0.0",
    authMode: "none",
    webhookRoutesDir: "webhook-routes",
  };
  assertEquals(
    redactServeOptions(opts as unknown as MergedServeOptions).webhookRoutesDir,
    "webhook-routes",
  );
});

Deno.test("redactServeOptions: reports the webhook routes poll interval", () => {
  const base = { port: 9090, host: "0.0.0.0", authMode: "none" };
  assertEquals(
    redactServeOptions(
      { ...base, webhookRoutesPoll: "30s" } as unknown as MergedServeOptions,
    ).webhookRoutesPoll,
    "30s",
  );
  assertEquals(
    redactServeOptions(base as unknown as MergedServeOptions)
      .webhookRoutesPoll,
    null,
  );
});

Deno.test("redactServeOptions: omits TLS key file", () => {
  const opts = {
    port: 443,
    host: "0.0.0.0",
    schedule: false,
    certFile: "/path/to/cert.pem",
    keyFile: "/path/to/key.pem",
    authMode: "admin-token",
    grantReload: "manual",
    trustProxy: true,
    verifyOnEnroll: false,
    detachRuns: false,
    hotReload: false,
    enableInternalApi: false,
    remoteOnly: false,
  };
  const redacted = redactServeOptions(
    opts as unknown as MergedServeOptions,
  );
  const tls = redacted.tls as Record<string, unknown>;
  assertEquals(tls.enabled, true);
  assertEquals(tls.certFile, "/path/to/cert.pem");
  assertEquals(Object.hasOwn(tls, "keyFile"), false);
});

Deno.test("redactServeOptions: an empty certificate path reports TLS off, as serve reads it", () => {
  const redacted = redactServeOptions(
    {
      port: 8080,
      host: "127.0.0.1",
      certFile: "",
      keyFile: "",
    } as unknown as MergedServeOptions,
  );
  assertEquals(redacted.tls, { enabled: false, certFile: null });
});

Deno.test("redactServeOptions: handles no webhooks", () => {
  const opts = {
    port: 9090,
    host: "127.0.0.1",
    schedule: true,
    authMode: "none",
    grantReload: "manual",
    trustProxy: false,
    verifyOnEnroll: false,
    detachRuns: false,
    hotReload: false,
    enableInternalApi: false,
    remoteOnly: false,
  };
  const redacted = redactServeOptions(
    opts as unknown as MergedServeOptions,
  );
  const webhooks = redacted.webhooks as Array<Record<string, unknown>>;
  assertEquals(webhooks.length, 0);
  assertEquals(redacted.port, 9090);
  assertEquals(redacted.authMode, "none");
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

type SyncEvent =
  | { kind: "mark"; relPath?: string }
  | { kind: "push" }
  | { kind: "pull"; subdirs?: readonly string[] }
  | { kind: "lock" }
  | { kind: "unlock" };

function createRecordingSyncService(): {
  service: DatastoreSyncService;
  events: SyncEvent[];
} {
  const events: SyncEvent[] = [];
  const service: DatastoreSyncService = {
    pullChanged: (options) => {
      events.push({ kind: "pull", subdirs: options?.subdirs });
      return Promise.resolve(0);
    },
    pushChanged: () => {
      events.push({ kind: "push" });
      return Promise.resolve(0);
    },
    markDirty: (options) => {
      events.push({ kind: "mark", relPath: options?.relPath });
      return Promise.resolve();
    },
  };
  return { service, events };
}

async function createSyncRepo(dir: string, managedConfig: boolean) {
  const repoDir = join(dir, "repo");
  const cacheRoot = join(dir, "cache");
  await ensureDir(join(repoDir, ".swamp"));
  await ensureDir(cacheRoot);
  await Deno.writeTextFile(
    join(repoDir, ".swamp.yaml"),
    stringifyYaml({
      swampVersion: "0.0.0",
      initializedAt: new Date().toISOString(),
      datastore: { type: "@test/remote", managedConfig },
    }),
  );
  const datastoreConfig: CustomDatastoreConfig = {
    type: "@test/remote",
    config: {},
    datastorePath: join(dir, "remote"),
    cachePath: cacheRoot,
  };
  const datastoreResolver = new DefaultDatastorePathResolver(
    repoDir,
    datastoreConfig,
  );
  if (managedConfig) {
    // Keyed by this run's temp dir, so it cannot leak into another test.
    registerManagedConfig(
      repoDir,
      true,
      datastoreResolver.resolvePath("config"),
    );
  }
  const { service, events } = createRecordingSyncService();
  const repoContext = createRepositoryContext({
    repoDir,
    enableIndexing: false,
    datastoreResolver,
    markDirty: buildMarkDirtyHook(service, cacheRoot, repoDir),
  });
  const ctx = {
    repoDir,
    repoContext,
    datastoreConfig,
    datastoreResolver,
    syncService: service,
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
  } as ConnectionContext;
  const cleanup = () => repoContext.catalogStore.close();
  return { repoDir, datastoreResolver, ctx, events, cleanup };
}

function registerRecordingLockProvider(events: SyncEvent[]): void {
  datastoreTypeRegistry.register({
    type: "@test/remote",
    name: "Test remote",
    description: "Records global lock use for the extension handler tests",
    isBuiltIn: false,
    createProvider: () => ({
      createLock: () => ({
        acquire: () => Promise.resolve(void events.push({ kind: "lock" })),
        release: () => Promise.resolve(void events.push({ kind: "unlock" })),
        withLock: <T>(fn: () => Promise<T>) => fn(),
        inspect: () => Promise.resolve(null),
        forceRelease: () => Promise.resolve(true),
      }),
      createVerifier: () => ({
        verify: () =>
          Promise.resolve({
            healthy: true,
            message: "ok",
            latencyMs: 1,
            datastoreType: "@test/remote",
          }),
      }),
      resolveDatastorePath: (repoDir: string) => join(repoDir, ".remote"),
    }),
  });
}

Deno.test("handleExtensionRm: fetches the lockfile under the global lock, then marks only it before the push under managedConfig (swamp-club#2415, swamp-club#2838)", async () => {
  await withTempDir(async (dir) => {
    const { datastoreResolver, ctx, events, cleanup } = await createSyncRepo(
      dir,
      true,
    );
    try {
      registerRecordingLockProvider(events);
      const configDir = datastoreResolver.resolvePath("config");
      await ensureDir(configDir);
      await Deno.writeTextFile(
        join(configDir, "upstream_extensions.json"),
        JSON.stringify({
          "@test/ext": {
            version: "1.0.0",
            pulledAt: "2026-01-01T00:00:00Z",
            files: [],
          },
        }),
      );
      const socket = createMockSocket();

      await handleExtensionRm(
        socket,
        ctx,
        "req-rm",
        { extensionName: "@test/ext" },
        new AbortController(),
        null,
      );

      assertEquals(JSON.parse(socket.sent[0]).type, "extension.rm");
      // the shared lockfile is pulled under the global lock before removal so a
      // stale cache cannot revert other instances' entries; it is the only file
      // to mark, as a bare markDirty() would walk the whole cache
      assertEquals(events, [
        { kind: "lock" },
        { kind: "pull", subdirs: ["config"] },
        { kind: "mark", relPath: "config/upstream_extensions.json" },
        { kind: "push" },
        { kind: "unlock" },
      ]);
    } finally {
      datastoreTypeRegistry.invalidateType("@test/remote");
      cleanup();
    }
  });
});

Deno.test("handleExtensionRm: neither marks nor pushes without managedConfig (swamp-club#2415)", async () => {
  await withTempDir(async (dir) => {
    const { repoDir, ctx, events, cleanup } = await createSyncRepo(dir, false);
    try {
      const lockfileDir = join(repoDir, "extensions", "models");
      await ensureDir(lockfileDir);
      await Deno.writeTextFile(
        join(lockfileDir, "upstream_extensions.json"),
        JSON.stringify({
          "@test/ext": {
            version: "1.0.0",
            pulledAt: "2026-01-01T00:00:00Z",
            files: [],
          },
        }),
      );
      const socket = createMockSocket();

      await handleExtensionRm(
        socket,
        ctx,
        "req-rm",
        { extensionName: "@test/ext" },
        new AbortController(),
        null,
      );

      assertEquals(JSON.parse(socket.sent[0]).type, "extension.rm");
      assertEquals(events, []);
    } finally {
      cleanup();
    }
  });
});

async function writeLocalLockfile(
  repoDir: string,
  entries: Record<string, unknown>,
): Promise<void> {
  const lockfileDir = join(repoDir, "extensions", "models");
  await ensureDir(lockfileDir);
  await Deno.writeTextFile(
    join(lockfileDir, "upstream_extensions.json"),
    JSON.stringify(entries),
  );
}

const TEST_EXT_ENTRY = {
  "@test/ext": {
    version: "1.0.0",
    pulledAt: "2026-01-01T00:00:00Z",
    files: [],
  },
};

Deno.test("handleServeReload: refreshes audit sinks after a local source refresh failure", async () => {
  await withTempDir(async (dir) => {
    const { repoDir, ctx, cleanup } = await createSyncRepo(dir, false);
    let rebuilt = 0;
    try {
      await writeLocalLockfile(repoDir, {});
      ctx.hotReload = true;
      ctx.auditSinkReloader = () => {
        rebuilt++;
        return Promise.resolve(0);
      };
      modelRegistry.setSourceRefresher(() =>
        Promise.reject(new Error("local source unavailable"))
      );
      const socket = createMockSocket();

      await handleServeReload(socket, ctx, "req-reload", null);

      assertEquals(rebuilt, 1);
      const response = JSON.parse(socket.sent[0]);
      assertEquals(response.payload.success, false);
      assertEquals(response.payload.localRefreshFailed, true);
    } finally {
      modelRegistry.setSourceRefresher(null);
      cleanup();
    }
  });
});

Deno.test("handleExtensionRm: a --hot-reload serve reloads after the removal and reports it (swamp-club#3594)", async () => {
  await withTempDir(async (dir) => {
    const { repoDir, ctx, cleanup } = await createSyncRepo(dir, false);
    try {
      await writeLocalLockfile(repoDir, TEST_EXT_ENTRY);
      let lockfileAtReload: string | undefined;
      ctx.extensionChangeReloader = async () => {
        lockfileAtReload = await Deno.readTextFile(
          join(repoDir, "extensions", "models", "upstream_extensions.json"),
        );
        return { success: true, reloadedCount: 2, errors: [] };
      };
      const socket = createMockSocket();

      await handleExtensionRm(
        socket,
        ctx,
        "req-rm",
        { extensionName: "@test/ext" },
        new AbortController(),
        null,
      );

      const response = JSON.parse(socket.sent[0]);
      assertEquals(response.type, "extension.rm");
      assertEquals(response.payload.serveReload, {
        status: "ok",
        reloadedCount: 2,
        errors: [],
      });
      assert(lockfileAtReload !== undefined);
      assertEquals(lockfileAtReload.includes("@test/ext"), false);
    } finally {
      cleanup();
    }
  });
});

Deno.test("handleExtensionRm: a failed reload still answers with the removal and withholds paths (swamp-club#3594)", async () => {
  await withTempDir(async (dir) => {
    const { repoDir, ctx, cleanup } = await createSyncRepo(dir, false);
    try {
      await writeLocalLockfile(repoDir, TEST_EXT_ENTRY);
      ctx.extensionChangeReloader = () =>
        Promise.resolve({
          success: false,
          reloadedCount: 0,
          errors: ["Hot-reload failed: cannot read /srv/repo/.swamp/x"],
        });
      const socket = createMockSocket();

      await handleExtensionRm(
        socket,
        ctx,
        "req-rm",
        { extensionName: "@test/ext" },
        new AbortController(),
        null,
      );

      const response = JSON.parse(socket.sent[0]);
      assertEquals(response.type, "extension.rm");
      assert(response.payload.data !== undefined);
      assertEquals(response.payload.serveReload.status, "failed");
      assertEquals(response.payload.serveReload.errors, [
        "An internal error occurred",
      ]);
    } finally {
      cleanup();
    }
  });
});

Deno.test("handleExtensionRm: a reloader that throws is reported as a failed reload (swamp-club#3594)", async () => {
  await withTempDir(async (dir) => {
    const { repoDir, ctx, cleanup } = await createSyncRepo(dir, false);
    try {
      await writeLocalLockfile(repoDir, TEST_EXT_ENTRY);
      ctx.extensionChangeReloader = () => Promise.reject(new Error("boom"));
      const socket = createMockSocket();

      await handleExtensionRm(
        socket,
        ctx,
        "req-rm",
        { extensionName: "@test/ext" },
        new AbortController(),
        null,
      );

      const response = JSON.parse(socket.sent[0]);
      assertEquals(response.type, "extension.rm");
      assertEquals(response.payload.serveReload, {
        status: "failed",
        reloadedCount: 0,
        errors: ["boom"],
      });
    } finally {
      cleanup();
    }
  });
});

Deno.test("handleExtensionRm: without --hot-reload the response carries no serveReload (swamp-club#3594)", async () => {
  await withTempDir(async (dir) => {
    const { repoDir, ctx, cleanup } = await createSyncRepo(dir, false);
    try {
      await writeLocalLockfile(repoDir, TEST_EXT_ENTRY);
      const socket = createMockSocket();

      await handleExtensionRm(
        socket,
        ctx,
        "req-rm",
        { extensionName: "@test/ext" },
        new AbortController(),
        null,
      );

      const response = JSON.parse(socket.sent[0]);
      assertEquals(response.type, "extension.rm");
      assertEquals("serveReload" in response.payload, false);
    } finally {
      cleanup();
    }
  });
});

Deno.test("handleExtensionInstall: a --hot-reload serve reloads after the install (swamp-club#3594)", async () => {
  await withTempDir(async (dir) => {
    const { repoDir, ctx, cleanup } = await createSyncRepo(dir, false);
    try {
      await writeLocalLockfile(repoDir, {});
      let reloads = 0;
      ctx.extensionChangeReloader = () => {
        reloads++;
        return Promise.resolve({ success: true, reloadedCount: 0, errors: [] });
      };
      const socket = createMockSocket();

      await handleExtensionInstall(
        socket,
        ctx,
        "req-install",
        new AbortController(),
        null,
      );

      const response = JSON.parse(socket.sent[0]);
      assertEquals(response.type, "extension.install");
      assertEquals(reloads, 1);
      assertEquals(response.payload.serveReload.status, "ok");
    } finally {
      cleanup();
    }
  });
});

Deno.test("handleExtensionPull: a version that is not CalVer is refused before any install work", async () => {
  await withTempDir(async (dir) => {
    const { repoDir, ctx, cleanup } = await createSyncRepo(dir, false);
    try {
      await writeLocalLockfile(repoDir, {});
      let reloads = 0;
      ctx.extensionChangeReloader = () => {
        reloads++;
        return Promise.resolve({ success: true, reloadedCount: 0, errors: [] });
      };
      const socket = createMockSocket();

      await handleExtensionPull(
        socket,
        ctx,
        "req-pull",
        { extensionName: "@test/ext@2026.3.1" },
        new AbortController(),
        null,
      );

      const frame = JSON.parse(socket.sent[0]);
      assertEquals(frame.error.code, "extension_pull_failed");
      assertStringIncludes(frame.error.message, "YYYY.MM.DD.MICRO");
      assertEquals(reloads, 0);
    } finally {
      cleanup();
    }
  });
});

Deno.test("handleExtensionPull: a trusted install policy refuses an untrusted extension before downloading", async () => {
  await withTempDir(async (dir) => {
    const { repoDir, ctx, cleanup } = await createSyncRepo(dir, false);
    try {
      await writeLocalLockfile(repoDir, {});
      const markerPath = join(repoDir, ".swamp.yaml");
      await Deno.writeTextFile(
        markerPath,
        (await Deno.readTextFile(markerPath)) +
          "extensionInstallPolicy: trusted\n",
      );
      const downloads: string[] = [];
      const socket = createMockSocket();
      await withMockedEnv(
        {
          HOME: dir,
          SWAMP_HOME: dir,
          SWAMP_CONFIG_DIR: join(dir, "config"),
          SWAMP_CLUB_URL: "https://registry.test",
          SWAMP_API_KEY: undefined,
        },
        () =>
          withMockedFetch((request) => {
            if (new URL(request.url).pathname.endsWith("/download")) {
              downloads.push(request.url);
            }
            return Promise.resolve(Response.json({
              name: "@acme/ext",
              description: "",
              latestVersion: "2026.01.01.1",
            }));
          }, () =>
            handleExtensionPull(
              socket,
              ctx,
              "req-pull",
              { extensionName: "@acme/ext@2026.01.01.1" },
              new AbortController(),
              null,
            )),
      );

      const frame = JSON.parse(socket.sent[0]);
      assertStringIncludes(
        frame.error.message,
        "swamp extension trust add acme",
      );
      assertEquals(downloads, []);
    } finally {
      cleanup();
    }
  });
});

Deno.test("handleExtensionUpdate: --check never reloads (swamp-club#3594)", async () => {
  await withTempDir(async (dir) => {
    const { repoDir, ctx, cleanup } = await createSyncRepo(dir, false);
    try {
      await writeLocalLockfile(repoDir, {});
      let reloads = 0;
      ctx.extensionChangeReloader = () => {
        reloads++;
        return Promise.resolve({ success: true, reloadedCount: 0, errors: [] });
      };
      const socket = createMockSocket();

      await handleExtensionUpdate(
        socket,
        ctx,
        "req-update",
        { checkOnly: true },
        new AbortController(),
        null,
      );

      const response = JSON.parse(socket.sent[0]);
      assertEquals(response.type, "extension.update");
      assertEquals(reloads, 0);
      assertEquals("serveReload" in response.payload, false);
    } finally {
      cleanup();
    }
  });
});

Deno.test("handleVaultMigrate: marks the new and the old config path before the push (swamp-club#2415)", async () => {
  const targetType = `@test/migrate-target-${crypto.randomUUID()}`;
  vaultTypeRegistry.register({
    type: targetType,
    name: "Migrate target",
    description: "In-memory vault for the migrate dirty-path test",
    isBuiltIn: false,
    createProvider: (name) => new MockVaultProvider(name),
  });
  try {
    await withTempDir(async (dir) => {
      const { repoDir, datastoreResolver, ctx, events, cleanup } =
        await createSyncRepo(dir, true);
      try {
        const vaultsDir = join(
          datastoreResolver.resolvePath("config"),
          "vaults",
        );
        await ensureDir(join(vaultsDir, "local_encryption"));
        await Deno.writeTextFile(
          join(vaultsDir, "local_encryption", "migrate-vault-id.yaml"),
          stringifyYaml({
            id: "migrate-vault-id",
            name: "migrate-vault",
            type: "local_encryption",
            config: { auto_generate: true, base_dir: repoDir },
            createdAt: new Date().toISOString(),
          }),
        );
        const vaults = await VaultService.fromRepository(repoDir);
        await vaults.put("migrate-vault", "probe-key", "probe-value");
        events.length = 0;
        const socket = createMockSocket();

        await handleVaultMigrate(
          socket,
          ctx,
          "req-migrate",
          { vaultName: "migrate-vault", targetType },
          new AbortController(),
          null,
        );

        assertEquals(JSON.parse(socket.sent[0]).type, "vault.migrate");
        assertEquals(events.at(-1), { kind: "push" });
        const marks = events.flatMap((e) =>
          e.kind === "mark" ? [e.relPath] : []
        );
        // the old path is marked so the scoped push sees it absent and deletes
        // it remotely, which a bare markDirty() would skip; each is marked
        // before its write and again after
        assertEquals(
          marks.sort(),
          [
            `config/vaults/${targetType}/migrate-vault-id.yaml`,
            `config/vaults/${targetType}/migrate-vault-id.yaml`,
            "config/vaults/local_encryption/migrate-vault-id.yaml",
            "config/vaults/local_encryption/migrate-vault-id.yaml",
          ].sort(),
        );
        assert(
          !(await Deno.stat(
            join(vaultsDir, "local_encryption", "migrate-vault-id.yaml"),
          ).then(() => true, () => false)),
          "the old config should be gone locally",
        );
      } finally {
        cleanup();
      }
    });
  } finally {
    vaultTypeRegistry.invalidateType(targetType);
  }
});

Deno.test("handleVaultMigrate: refuses a local_encryption target naming its own key source (swamp-club#2690)", async () => {
  const sourceType = `@test/migrate-source-${crypto.randomUUID()}`;
  vaultTypeRegistry.register({
    type: sourceType,
    name: "Migrate source",
    description: "In-memory vault for the migrate key-source test",
    isBuiltIn: false,
    createProvider: (name) => new MockVaultProvider(name),
  });
  try {
    await withTempDir(async (dir) => {
      const { datastoreResolver, ctx, cleanup } = await createSyncRepo(
        dir,
        true,
      );
      try {
        const vaultsDir = join(
          datastoreResolver.resolvePath("config"),
          "vaults",
        );
        const sourcePath = join(vaultsDir, sourceType, "source-vault-id.yaml");
        await ensureDir(dirname(sourcePath));
        await Deno.writeTextFile(
          sourcePath,
          stringifyYaml({
            id: "source-vault-id",
            name: "source-vault",
            type: sourceType,
            config: {},
            createdAt: new Date().toISOString(),
          }),
        );
        const outsideKey = join(dir, "outside", "key");
        const socket = createMockSocket();

        await handleVaultMigrate(
          socket,
          ctx,
          "req-migrate",
          {
            vaultName: "source-vault",
            targetType: "local_encryption",
            targetConfig: { auto_generate: true, key_file: outsideKey },
          },
          new AbortController(),
          null,
        );

        const frame = JSON.parse(socket.sent[0]);
        assertEquals(frame.type, "error");
        assertStringIncludes(frame.error.message, "Cannot set key_file");
        await Deno.stat(sourcePath);
        assert(
          !(await Deno.stat(outsideKey).then(() => true, () => false)),
          "no key file should be written outside the repo",
        );
      } finally {
        cleanup();
      }
    });
  } finally {
    vaultTypeRegistry.invalidateType(sourceType);
  }
});

Deno.test("handleExtensionList: reads the managed lockfile and the transitional local one, not the models dir (swamp-club#2483)", async () => {
  await withTempDir(async (dir) => {
    const { repoDir, datastoreResolver, ctx, cleanup } = await createSyncRepo(
      dir,
      true,
    );
    try {
      const entry = {
        version: "1.0.0",
        pulledAt: "2026-01-01T00:00:00Z",
        files: [],
      };
      const configDir = datastoreResolver.resolvePath("config");
      await ensureDir(configDir);
      await Deno.writeTextFile(
        join(configDir, "upstream_extensions.json"),
        JSON.stringify({ "@test/team": entry }),
      );
      await ensureDir(join(repoDir, ".swamp", "config"));
      await Deno.writeTextFile(
        join(repoDir, ".swamp", "config", "upstream_extensions.json"),
        JSON.stringify({ "@test/auto": entry }),
      );
      await ensureDir(
        join(repoDir, ".swamp", "config", "pulled-extensions", "@test", "auto"),
      );
      // A pre-migrate models-dir lockfile must be ignored.
      await ensureDir(join(repoDir, "extensions", "models"));
      await Deno.writeTextFile(
        join(repoDir, "extensions", "models", "upstream_extensions.json"),
        JSON.stringify({ "@test/stale": entry }),
      );
      const socket = createMockSocket();

      await handleExtensionList(
        socket,
        ctx,
        "req-list",
        new AbortController(),
        null,
      );

      const message = JSON.parse(socket.sent[0]);
      assertEquals(message.type, "extension.list");
      const names = message.payload.data.extensions.map((
        e: { name: string },
      ) => e.name);
      assertEquals(names, ["@test/auto", "@test/team"]);
    } finally {
      cleanup();
    }
  });
});

Deno.test("handleDoctorExtensions: a pinned extension missing from disk fails the report and is named", async () => {
  await withTempDir(async (dir) => {
    const { repoDir, ctx, cleanup } = await createSyncRepo(dir, false);
    try {
      await ensureDir(join(repoDir, "extensions", "models"));
      await Deno.writeTextFile(
        join(repoDir, "extensions", "models", "upstream_extensions.json"),
        JSON.stringify({
          "@example/missing": {
            version: "1.0.0",
            pulledAt: "2026-01-01T00:00:00.000Z",
            files: [".swamp/pulled-extensions/@example/missing/manifest.yaml"],
          },
        }),
      );
      const socket = createMockSocket();

      await handleDoctorExtensions(
        socket,
        ctx,
        "req-doctor",
        new AbortController(),
        null,
      );

      const message = JSON.parse(socket.sent[0]);
      assertEquals(message.type, "doctor.extensions");
      const report = message.payload.data;
      assertEquals(report.overallStatus, "fail");
      assertEquals(
        report.missingExtensions.map((
          m: { name: string; state: string; remedy: string },
        ) => [m.name, m.state, m.remedy]),
        [["@example/missing", "absent", "install"]],
      );
    } finally {
      cleanup();
    }
  });
});

const BROKEN_WORKFLOW_YAML = `id: "550e8400-e29b-41d4-a716-446655440003"
name: broken-remote
jobs:
  - name: job
    steps:
      - name: step
        task:
          type: not_a_real_task
`;

Deno.test("handleDoctorWorkflows: checks the dirs the server loads workflows from (swamp-club#2942)", async () => {
  await withTempDir(async (dir) => {
    const repoDir = join(dir, "repo");
    const configBase = join(dir, "config-base");
    const extensionDir = join(repoDir, "extensions", "workflows");
    const pulledDir = join(dir, "pulled");
    // Keyed by this run's temp dir, so it cannot leak into another test.
    registerManagedConfig(repoDir, true, configBase);
    await ensureDir(join(configBase, "workflows"));
    await ensureDir(join(extensionDir, "nested"));
    await ensureDir(pulledDir);
    await Deno.writeTextFile(
      join(configBase, "workflows", "workflow-broken.yaml"),
      BROKEN_WORKFLOW_YAML,
    );
    await Deno.writeTextFile(
      join(extensionDir, "nested", "broken.yml"),
      BROKEN_WORKFLOW_YAML,
    );
    // Stale repo-local dirs the server never reads: must not be checked.
    await ensureDir(join(repoDir, "workflows"));
    await Deno.writeTextFile(
      join(repoDir, "workflows", "workflow-stale.yaml"),
      BROKEN_WORKFLOW_YAML,
    );

    const repoContext = createRepositoryContext({
      repoDir,
      enableIndexing: false,
      workflowsDir: extensionDir,
    });
    try {
      await Deno.writeTextFile(
        join(pulledDir, "broken.yaml"),
        BROKEN_WORKFLOW_YAML,
      );
      repoContext.extensionWorkflowRepo?.updateAdditionalDirs([pulledDir]);
      const ctx = {
        repoDir,
        repoContext,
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
        },
      } as unknown as ConnectionContext;
      const socket = createMockSocket();

      await handleDoctorWorkflows(
        socket,
        ctx,
        "req-doctor",
        new AbortController(),
        null,
      );

      const message = JSON.parse(socket.sent[0]);
      assertEquals(message.type, "doctor.workflows");
      const report = message.payload.data as {
        overallStatus: string;
        workflows: { file: string }[];
      };
      assertEquals(report.overallStatus, "fail");
      assertPathArrayEquals(report.workflows.map((w) => w.file), [
        join(configBase, "workflows", "workflow-broken.yaml"),
        join(extensionDir, "nested", "broken.yml"),
        join(pulledDir, "broken.yaml"),
      ]);
    } finally {
      repoContext.catalogStore.close();
    }
  });
});

Deno.test("handleRunDoctor: the fix's run saves stage into a root unit over the repository context's hook (swamp-club#3056)", async () => {
  const marks: (string | undefined)[] = [];
  const markDirty = (path?: string) => {
    marks.push(path);
    return Promise.resolve();
  };
  const settled: string[] = [];
  const ctx = {
    instanceId: "self",
    controlPlaneStore: {
      get: (key: string) =>
        Promise.resolve(key === "heartbeats/self" ? new Uint8Array([1]) : null),
    },
    runTracker: {
      findAll: () => [],
      findStaleRuns: () => [],
      findById: () => null,
      markSettled: (id: string) => settled.push(id),
    },
    repoContext: {
      markDirty,
      workflowRunRepo: {
        findStepStarts: () => Promise.resolve([]),
        findGlobalByStatus: () =>
          Promise.resolve([{
            run: {
              id: "run-1",
              instanceId: "dead-peer",
              interruptOrphaned: () => {},
              markContinuable: () => {},
            },
            workflowId: "wf-1",
          }]),
        save: () => signalChange(markDirty, { kind: "write", path: "run-1" }),
      },
    },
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
    },
  } as unknown as ConnectionContext;
  const reports: UnscopedChange[] = [];
  const dispose = useUnscopedChangeReporterForTesting((report) => {
    reports.push(report);
  });
  try {
    await handleRunDoctor(createMockSocket(), ctx, "req-doctor", {
      fix: true,
    }, null);
  } finally {
    dispose();
  }
  assertEquals(reports, []);
  assertEquals(marks, ["run-1"]);
  assertEquals(settled, ["run-1"]);
});

Deno.test("handleRunDoctor: fix closes an interrupted row whose renamed workflow's run finished (swamp-club#2917)", async () => {
  await withTempDir(async (dir) => {
    const tracker = new RunTrackerStore(join(dir, "run_tracker.db"));
    try {
      const workflowId = crypto.randomUUID() as WorkflowId;
      const run = WorkflowRun.fromData({
        id: crypto.randomUUID(),
        workflowId,
        workflowName: "old-name",
        status: "succeeded",
        startedAt: new Date().toISOString(),
        jobs: [],
        tags: {},
      });
      const now = new Date().toISOString();
      tracker.register(ActiveRun.fromData({
        id: run.id,
        runKind: "workflow",
        modelType: null,
        methodName: null,
        workflowName: "old-name",
        pid: 2147483647,
        hostname: "some-host",
        startedAt: now,
        heartbeatAt: now,
        status: "running",
      }));
      tracker.complete(run.id, "interrupted");
      const ctx = {
        repoDir: dir,
        runTracker: tracker,
        repoContext: {
          workflowRunRepo: {
            findById: (wfId: WorkflowId, runId: WorkflowRunId) =>
              Promise.resolve(
                wfId === workflowId && runId === run.id ? run : null,
              ),
            listWorkflowIds: () => Promise.resolve([workflowId]),
          },
          workflowRepo: { findByName: () => Promise.resolve(null) },
        },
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
        },
      } as unknown as ConnectionContext;

      await handleRunDoctor(createMockSocket(), ctx, "req-1", {}, null);
      assertEquals(tracker.findById(run.id)?.settled, false);

      await handleRunDoctor(
        createMockSocket(),
        ctx,
        "req-2",
        { fix: true },
        null,
      );
      assertEquals(tracker.findById(run.id)?.status, "completed");
    } finally {
      tracker.close();
    }
  });
});

/** A pid no process has: the largest a 32-bit pid_t holds. */
const DEAD_PID = 2147483647;

function runningRecord(pid: number, instanceId: string): WorkflowRun {
  return WorkflowRun.fromData({
    id: crypto.randomUUID(),
    workflowId: crypto.randomUUID(),
    workflowName: "deploy",
    status: "running",
    startedAt: new Date().toISOString(),
    pid,
    instanceId,
    jobs: [],
    tags: {},
  });
}

function registerLocalRow(tracker: RunTrackerStore, run: WorkflowRun): void {
  const now = new Date().toISOString();
  tracker.register(ActiveRun.fromData({
    id: run.id,
    runKind: "workflow",
    modelType: null,
    methodName: null,
    workflowName: run.workflowName,
    pid: run.pid!,
    hostname: hostname(),
    instanceId: run.instanceId,
    startedAt: now,
    heartbeatAt: now,
    status: "running",
  }));
}

interface DoctorReply {
  orphanedWorkflowRuns: number;
  orphanedReaped: number;
}

async function doctorScan(
  tracker: RunTrackerStore,
  runs: WorkflowRun[],
  heartbeats: string[],
  fix: boolean,
): Promise<{ reply: DoctorReply; saved: string[]; reads: string[] }> {
  const saved: string[] = [];
  const reads: string[] = [];
  const ctx = {
    instanceId: "self",
    controlPlaneStore: {
      get: (key: string) => {
        reads.push(key);
        return Promise.resolve(
          heartbeats.some((id) => key === `heartbeats/${id}`)
            ? new Uint8Array([1])
            : null,
        );
      },
    },
    runTracker: tracker,
    repoContext: {
      markDirty: () => Promise.resolve(),
      workflowRunRepo: {
        findStepStarts: () => Promise.resolve([]),
        findGlobalByStatus: () =>
          Promise.resolve(
            runs.map((run) => ({ run, workflowId: run.workflowId })),
          ),
        save: (_workflowId: WorkflowId, run: WorkflowRun) => {
          saved.push(run.id);
          return Promise.resolve();
        },
        findById: (_workflowId: WorkflowId, runId: WorkflowRunId) =>
          Promise.resolve(runs.find((run) => run.id === runId) ?? null),
        listWorkflowIds: () => Promise.resolve([]),
      },
      workflowRepo: { findByName: () => Promise.resolve(null) },
    },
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
    },
  } as unknown as ConnectionContext;
  const socket = createMockSocket();
  await handleRunDoctor(socket, ctx, "req-doctor", { fix }, null);
  return { reply: JSON.parse(socket.sent[0]).payload, saved, reads };
}

async function withDoctorTracker(
  fn: (tracker: RunTrackerStore) => Promise<void>,
): Promise<void> {
  await withTempDir(async (dir) => {
    const tracker = new RunTrackerStore(join(dir, "run_tracker.db"));
    try {
      await fn(tracker);
    } finally {
      tracker.close();
    }
  });
}

Deno.test("handleRunDoctor: without recorded heartbeats, a run a live process on this host owns is not orphaned (swamp-club#3059)", async () => {
  await withDoctorTracker(async (tracker) => {
    // another live process: a row under this pid is a predecessor where
    // start times are unknown (Windows)
    const run = runningRecord(Deno.ppid, "peer");
    registerLocalRow(tracker, run);

    const report = await doctorScan(tracker, [run], [], false);
    assertEquals(report.reply.orphanedWorkflowRuns, 0);

    const fix = await doctorScan(tracker, [run], [], true);
    assertEquals(fix.reply.orphanedWorkflowRuns, 0);
    assertEquals(fix.reply.orphanedReaped, 0);
    assertEquals(fix.saved, []);
    assertEquals(run.status, "running");
    assertEquals(tracker.findById(run.id)?.status, "running");
  });
});

Deno.test("handleRunDoctor: without recorded heartbeats, another instance's run with no tracker row is left alone", async () => {
  await withDoctorTracker(async (tracker) => {
    const run = runningRecord(DEAD_PID, "peer");

    const fix = await doctorScan(tracker, [run], [], true);

    assertEquals(fix.reply.orphanedWorkflowRuns, 0);
    assertEquals(fix.saved, []);
    assertEquals(run.status, "running");
  });
});

Deno.test("handleRunDoctor: without recorded heartbeats, fix interrupts a run whose owner on this host is dead", async () => {
  await withDoctorTracker(async (tracker) => {
    const run = runningRecord(DEAD_PID, "old-instance");
    registerLocalRow(tracker, run);

    const report = await doctorScan(tracker, [run], [], false);
    assertEquals(report.reply.orphanedWorkflowRuns, 1);
    assertEquals(report.reply.orphanedReaped, 0);
    assertEquals(report.saved, []);

    tracker.complete(run.id, "interrupted");
    const fix = await doctorScan(tracker, [run], [], true);
    assertEquals(fix.reply.orphanedReaped, 1);
    assertEquals(fix.saved, [run.id]);
    assertEquals(run.status, "interrupted");
    assertEquals(run.tags.interrupt_reason, "doctor_reap");
    assertEquals(tracker.findById(run.id)?.cancelReason, "doctor_reap");
  });
});

Deno.test("handleRunDoctor: with heartbeats recorded, fix interrupts a run of an instance that has none", async () => {
  await withDoctorTracker(async (tracker) => {
    const run = runningRecord(DEAD_PID, "peer");

    const fix = await doctorScan(tracker, [run], ["self"], true);

    assertEquals(fix.reply.orphanedWorkflowRuns, 1);
    assertEquals(fix.reply.orphanedReaped, 1);
    assertEquals(fix.saved, [run.id]);
    assertEquals(run.status, "interrupted");
  });
});

Deno.test("handleRunDoctor: a run of an instance that still has a heartbeat is not orphaned", async () => {
  await withDoctorTracker(async (tracker) => {
    const run = runningRecord(DEAD_PID, "peer");

    const fix = await doctorScan(tracker, [run], ["self", "peer"], true);

    assertEquals(fix.reply.orphanedWorkflowRuns, 0);
    assertEquals(fix.saved, []);
    assertEquals(run.status, "running");
  });
});

Deno.test("handleRunDoctor: reads each instance's heartbeat once for the whole scan", async () => {
  await withDoctorTracker(async (tracker) => {
    const runs = [
      runningRecord(DEAD_PID, "peer"),
      runningRecord(DEAD_PID, "peer"),
    ];

    const report = await doctorScan(tracker, runs, ["self"], false);

    assertEquals(report.reply.orphanedWorkflowRuns, 2);
    assertEquals(report.reads.toSorted(), [
      "heartbeats/peer",
      "heartbeats/self",
    ]);
  });
});

Deno.test("serveDatastoreSetupDeps: marks the open catalog for rebuild instead of deleting it", async () => {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-serve-setup-" });
  try {
    const catalogFile = join(repoDir, ".swamp", "data", "_catalog.db");
    await ensureDir(dirname(catalogFile));
    await Deno.writeTextFile(catalogFile, "live");
    let invalidations = 0;

    const deps = serveDatastoreSetupDeps(repoDir, {
      invalidate: () => {
        invalidations++;
      },
    });
    await deps.invalidateCatalog(repoDir);

    assertEquals(invalidations, 1);
    assertEquals(await Deno.readTextFile(catalogFile), "live");
  } finally {
    await Deno.remove(repoDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("serveDatastoreSetupDeps: refuses expressions in a client's config instead of resolving them", async () => {
  const deps = serveDatastoreSetupDeps("/unused", { invalidate: () => {} });
  for (
    const config of [
      { auth: { clientSecret: "${{ env.AZURE_CLIENT_SECRET }}" } },
      { endpoints: ["https://${{ vault.get(infra, host) }}/api"] },
      { namespace: "${{ env.TEAM }}" },
    ]
  ) {
    await assertRejects(
      () => deps.resolveConfigExpressions("/unused", config),
      UserError,
      "does not resolve expressions in the config or the namespace",
    );
  }
});

Deno.test("serveDatastoreSetupDeps: passes a config without expressions through unchanged", async () => {
  const deps = serveDatastoreSetupDeps("/unused", { invalidate: () => {} });
  const config = { bucket: "my-bucket", region: "us-east-1", retries: 3 };
  assertEquals(await deps.resolveConfigExpressions("/unused", config), config);
});

const LEASE_VIEWER: Principal = { kind: "user", id: "viewer" };

function leaseGrant(overrides: Partial<Grant>): Grant {
  return {
    id: crypto.randomUUID(),
    subject: { kind: "user", name: "viewer" },
    effect: "allow",
    actions: ["read"],
    resource: { kind: "data", pattern: "*" },
    state: "active",
    source: "method",
    createdBy: { kind: "user", id: "admin" },
    createdAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function leaseListCtx(
  grants: Grant[] | null,
  predicates: string[],
): ConnectionContext {
  const lease = {
    name: "lease-d-1",
    createdAt: "2026-06-09T11:59:00.000Z",
    attributes: {
      leaseId: "d-1",
      dispatchId: "d-1",
      workerName: "gpu-1",
      modelType: "command/shell",
      modelId: "m-1",
      methodName: "execute",
      state: "active",
      hasWrites: false,
      createdAt: "2026-06-09T11:58:00.000Z",
    },
  };
  return {
    repoDir: "/tmp/unused",
    repoContext: {
      dataQueryService: {
        query: (predicate: string) => {
          predicates.push(predicate);
          return Promise.resolve([lease]);
        },
      },
      unifiedDataRepo: { namespace: "repo-ns" },
    } as unknown as ConnectionContext["repoContext"],
    authConfig: {
      mode: grants ? "token" as const : "none" as const,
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
    },
    ...(grants
      ? {
        policySnapshotLoader: {
          decisionService: new GrantBasedAccessDecisionService(
            new PolicySnapshot(grants, [], createConditionEvaluator()),
          ),
        } as unknown as PolicySnapshotLoader,
      }
      : {}),
  } as unknown as ConnectionContext;
}

Deno.test("handleWorkerLeaseList: refuses a principal without the admin access grant", async () => {
  const predicates: string[] = [];
  const socket = createMockSocket();
  await handleWorkerLeaseList(
    socket,
    leaseListCtx([leaseGrant({})], predicates),
    "req-leases",
    new AbortController(),
    LEASE_VIEWER,
    { dispatchIds: ["d-1"] },
  );
  const frame = JSON.parse(socket.sent[0]);
  assertEquals(frame.type, "error");
  assertEquals(frame.error.code, "unauthorized");
  assertEquals(predicates.length, 0);
});

Deno.test("handleWorkerLeaseList: returns leases for an admin, scoped to the repo namespace", async () => {
  const predicates: string[] = [];
  const socket = createMockSocket();
  await handleWorkerLeaseList(
    socket,
    leaseListCtx([
      leaseGrant({
        actions: ["admin"],
        resource: { kind: "access", pattern: "*" },
      }),
    ], predicates),
    "req-leases",
    new AbortController(),
    LEASE_VIEWER,
    { dispatchIds: ["d-1"], endedWithinMs: 10_000 },
  );
  const frame = JSON.parse(socket.sent[0]);
  assertEquals(frame.type, "worker.lease.list");
  assertEquals(frame.payload.data.count, 1);
  assertEquals(frame.payload.data.leases[0].workerName, "gpu-1");
  assertStringIncludes(predicates[0], 'ns == "repo-ns"');
  assertStringIncludes(predicates[0], 'name in ["lease-d-1"]');
});

Deno.test("handleRunDoctor: reports an unreadable record, and settles it only with fix", async () => {
  const scan = async (fix: boolean) => {
    const dir = await Deno.makeTempDir({ prefix: "swamp-doctor-unreadable-" });
    const tracker = new RunTrackerStore(join(dir, "tracker.db"));
    try {
      const runId = crypto.randomUUID();
      tracker.register(ActiveRun.createWorkflowRun({
        id: runId,
        workflowName: "wf",
        pid: 2147483647,
        hostname: hostname(),
      }));
      const saved: string[] = [];
      const ctx = {
        runTracker: tracker,
        repoContext: {
          markDirty: () => Promise.resolve(),
          workflowRunRepo: {
            findUnreadableRuns: () =>
              Promise.resolve([{
                workflowId: crypto.randomUUID(),
                runId,
                path: "/runs/workflow-run.yaml",
                reason: "it is empty",
                damaged: true,
              }]),
            isRunDamaged: () => Promise.resolve(true),
            save: (_workflowId: WorkflowId, run: WorkflowRun) => {
              saved.push(run.status);
              return Promise.resolve();
            },
          },
        },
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
        },
      } as unknown as ConnectionContext;
      const socket = createMockSocket();
      await handleRunDoctor(socket, ctx, "req-doctor", { fix }, null);
      return { reply: JSON.parse(socket.sent[0]).payload, saved };
    } finally {
      tracker.close();
      await Deno.remove(dir, { recursive: true }).catch(
        Deno.build.os === "windows" ? () => {} : (error) => {
          throw error;
        },
      );
    }
  };

  const report = await scan(false);
  assertEquals(report.reply.unreadableRuns.length, 1);
  assertEquals(report.reply.unreadableReaped, 0);
  assertEquals(report.saved, []);

  const fixed = await scan(true);
  assertEquals(fixed.reply.unreadableReaped, 1);
  assertEquals(fixed.saved, ["failed"]);
});

Deno.test("handleServeReload: reloads a serve started without --hot-reload", async () => {
  await withTempDir(async (dir) => {
    const { repoDir, ctx, cleanup } = await createSyncRepo(dir, false);
    try {
      await writeLocalLockfile(repoDir, {});
      ctx.hotReload = false;
      const socket = createMockSocket();

      await handleServeReload(socket, ctx, "req-reload", null);

      const response = JSON.parse(socket.sent[0]);
      assertEquals(response.type, "serve.reload");
      assertEquals(response.payload.success, true);
    } finally {
      cleanup();
    }
  });
});

Deno.test("handleServeReload: refuses a principal without the admin access grant", async () => {
  const socket = createMockSocket();
  let built = 0;
  const ctx = leaseListCtx([leaseGrant({})], []);
  ctx.serveReloadOptions = () => {
    built++;
    return {};
  };

  await handleServeReload(socket, ctx, "req-reload", LEASE_VIEWER);

  const frame = JSON.parse(socket.sent[0]);
  assertEquals(frame.type, "error");
  assertEquals(frame.error.code, "unauthorized");
  assertEquals(built, 0);
});

Deno.test("handleServeReload: uses the serve's shared reload options, tagged with who asked", async () => {
  await withTempDir(async (dir) => {
    const { repoDir, ctx, cleanup } = await createSyncRepo(dir, false);
    try {
      await writeLocalLockfile(repoDir, {});
      const triggers: string[] = [];
      let settingsReloads = 0;
      ctx.serveReloadOptions = (context) => {
        triggers.push(context.trigger);
        return {
          settingsReloader: () => {
            settingsReloads++;
            return Promise.resolve({
              config: null,
              report: {
                applied: ["dashboard"],
                needsRestart: [],
                overridden: [],
              },
            });
          },
        };
      };
      const socket = createMockSocket();

      await handleServeReload(socket, ctx, "req-reload", null);

      assertEquals(triggers, ["reload"]);
      assertEquals(settingsReloads, 1);
      const response = JSON.parse(socket.sent[0]);
      assertEquals(response.payload.settings.applied, ["dashboard"]);
    } finally {
      cleanup();
    }
  });
});

const readWorkers = leaseGrant({
  actions: ["read"],
  resource: { kind: "access", pattern: "worker" },
});

async function firstFrame(
  run: (socket: WebSocket & { sent: string[] }) => Promise<void>,
): Promise<{ type: string; error?: { code: string; message: string } }> {
  const socket = createMockSocket();
  await run(socket);
  return JSON.parse(socket.sent[0]);
}

Deno.test("handleWorkerList: read on access:worker lists workers without admin", async () => {
  const frame = await firstFrame((socket) =>
    handleWorkerList(
      socket,
      leaseListCtx([readWorkers], []),
      "req-workers",
      new AbortController(),
      LEASE_VIEWER,
    )
  );
  assertEquals(frame.type, "worker.list");
});

Deno.test("handleWorkerList: an access:* admin still lists workers", async () => {
  const frame = await firstFrame((socket) =>
    handleWorkerList(
      socket,
      leaseListCtx([
        leaseGrant({
          actions: ["admin"],
          resource: { kind: "access", pattern: "*" },
        }),
      ], []),
      "req-workers",
      new AbortController(),
      LEASE_VIEWER,
    )
  );
  assertEquals(frame.type, "worker.list");
});

Deno.test("handleWorkerList: a caller with no grant is refused, naming read on access:worker", async () => {
  const frame = await firstFrame((socket) =>
    handleWorkerList(
      socket,
      leaseListCtx([leaseGrant({})], []),
      "req-workers",
      new AbortController(),
      LEASE_VIEWER,
    )
  );
  assertEquals(frame.error?.code, "unauthorized");
  assertStringIncludes(frame.error?.message ?? "", "access:worker");
});

Deno.test("handleWorkerQueueList, handleWorkerLeaseList and handleWorkerTokenList: read on access:worker is not enough", async () => {
  const ctx = leaseListCtx([readWorkers], []);
  const frames = await Promise.all([
    firstFrame((socket) =>
      handleWorkerQueueList(
        socket,
        ctx,
        "req-queue",
        new AbortController(),
        LEASE_VIEWER,
      )
    ),
    firstFrame((socket) =>
      handleWorkerLeaseList(
        socket,
        ctx,
        "req-leases",
        new AbortController(),
        LEASE_VIEWER,
        { dispatchIds: ["d-1"] },
      )
    ),
    firstFrame((socket) =>
      handleWorkerTokenList(
        socket,
        ctx,
        "req-tokens",
        new AbortController(),
        LEASE_VIEWER,
      )
    ),
  ]);
  assertEquals(frames.map((frame) => frame.error?.code), [
    "unauthorized",
    "unauthorized",
    "unauthorized",
  ]);
});

const UPDATER: Principal = { kind: "user", id: "viewer" };
const narrowUpdate = leaseGrant({
  actions: ["admin"],
  resource: { kind: "access", pattern: "swamp/extension-update" },
});

function withGrants(
  ctx: ConnectionContext,
  grants: Grant[],
): ConnectionContext {
  return {
    ...ctx,
    authConfig: { ...ctx.authConfig!, mode: "token" },
    policySnapshotLoader: {
      decisionService: new GrantBasedAccessDecisionService(
        new PolicySnapshot(grants, [], createConditionEvaluator()),
      ),
    } as unknown as PolicySnapshotLoader,
  };
}

Deno.test("handleExtensionUpdate: admin on access:swamp/extension-update updates without admin on the model kind", async () => {
  await withTempDir(async (dir) => {
    const { repoDir, ctx, cleanup } = await createSyncRepo(dir, false);
    try {
      await writeLocalLockfile(repoDir, {});
      const frame = await firstFrame((socket) =>
        handleExtensionUpdate(
          socket,
          withGrants(ctx, [narrowUpdate]),
          "req-update",
          { checkOnly: true },
          new AbortController(),
          UPDATER,
        )
      );
      assertEquals(frame.type, "extension.update");
    } finally {
      cleanup();
    }
  });
});

Deno.test("handleExtensionUpdate: a caller with neither grant is refused", async () => {
  const frame = await firstFrame((socket) =>
    handleExtensionUpdate(
      socket,
      leaseListCtx([leaseGrant({})], []),
      "req-update",
      { checkOnly: true },
      new AbortController(),
      UPDATER,
    )
  );
  assertEquals(frame.error?.code, "unauthorized");
  assertStringIncludes(frame.error?.message ?? "", "admin");
});

Deno.test("handleExtensionPull and handleExtensionInstall: admin on access:swamp/extension-update adds no extension", async () => {
  const ctx = leaseListCtx([narrowUpdate], []);
  const pull = await firstFrame((socket) =>
    handleExtensionPull(
      socket,
      ctx,
      "req-pull",
      { extensionName: "@test/ext" },
      new AbortController(),
      UPDATER,
    )
  );
  assertEquals(pull.error?.code, "unauthorized");
  const install = await firstFrame((socket) =>
    handleExtensionInstall(
      socket,
      ctx,
      "req-install",
      new AbortController(),
      UPDATER,
    )
  );
  assertEquals(install.error?.code, "unauthorized");
});

Deno.test("handleExtensionInstall: without --hot-reload the extension workflows are rescanned and no serveReload is reported", async () => {
  await withTempDir(async (dir) => {
    const { repoDir, ctx, cleanup } = await createSyncRepo(dir, false);
    try {
      await writeLocalLockfile(repoDir, {});
      let rescans = 0;
      ctx.workflowReloader = () => {
        rescans++;
        return Promise.resolve(1);
      };
      const socket = createMockSocket();

      await handleExtensionInstall(
        socket,
        ctx,
        "req-install",
        new AbortController(),
        null,
      );

      const response = JSON.parse(socket.sent[0]);
      assertEquals(response.type, "extension.install");
      assertEquals(rescans, 1);
      assertEquals("serveReload" in response.payload, false);
    } finally {
      cleanup();
    }
  });
});

Deno.test("handleExtensionRm: without --hot-reload a failed workflow rescan still answers with the removal", async () => {
  await withTempDir(async (dir) => {
    const { repoDir, ctx, cleanup } = await createSyncRepo(dir, false);
    try {
      await writeLocalLockfile(repoDir, TEST_EXT_ENTRY);
      ctx.workflowReloader = () => Promise.reject(new Error("rescan failed"));
      const socket = createMockSocket();

      await handleExtensionRm(
        socket,
        ctx,
        "req-rm",
        { extensionName: "@test/ext" },
        new AbortController(),
        null,
      );

      const response = JSON.parse(socket.sent[0]);
      assertEquals(response.type, "extension.rm");
    } finally {
      cleanup();
    }
  });
});

Deno.test("handleExtensionInstall: a --hot-reload serve leaves the workflow rescan to its reloader", async () => {
  await withTempDir(async (dir) => {
    const { repoDir, ctx, cleanup } = await createSyncRepo(dir, false);
    try {
      await writeLocalLockfile(repoDir, {});
      let rescans = 0;
      ctx.workflowReloader = () => {
        rescans++;
        return Promise.resolve(1);
      };
      ctx.extensionChangeReloader = () =>
        Promise.resolve({ success: true, reloadedCount: 0, errors: [] });
      const socket = createMockSocket();

      await handleExtensionInstall(
        socket,
        ctx,
        "req-install",
        new AbortController(),
        null,
      );

      assertEquals(rescans, 0);
    } finally {
      cleanup();
    }
  });
});

Deno.test("serveSetupExtensionInput: an extension datastore's cache is what setup moves from, so its control plane is carried, with this serve's own heartbeat set aside (swamp-club#5707)", () => {
  const payload = { type: "@swamp/s3-datastore", config: { bucket: "b" } };
  const fromBucket = serveSetupExtensionInput(payload, {
    repoDir: "/repo",
    repoId: "r",
    current: {
      type: "@swamp/s3-datastore",
      config: { bucket: "old" },
      datastorePath: "/remote",
      cachePath: "/cache/r",
      namespace: "infra",
    } as CustomDatastoreConfig,
    instanceId: "self",
  });
  assertEquals(fromBucket.outgoingCachePath, "/cache/r");
  assertEquals(fromBucket.outgoingNamespace, "infra");
  assertEquals(fromBucket.ownHeartbeatId, "self");
  const fromFilesystem = serveSetupExtensionInput(payload, {
    repoDir: "/repo",
    current: { type: "filesystem", path: "/repo/.swamp" },
  });
  assertEquals(fromFilesystem.outgoingCachePath, undefined);
  const fromNamespacedFilesystem = serveSetupExtensionInput(payload, {
    repoDir: "/repo",
    current: { type: "filesystem", path: "/shared", namespace: "infra" },
  });
  assertEquals(fromNamespacedFilesystem.outgoingNamespace, "infra");
  const unresolved = serveSetupExtensionInput(payload, { repoDir: "/repo" });
  assertEquals(unresolved.outgoingCachePath, undefined);
  assertEquals(unresolved.outgoingDatastorePath, undefined);
});
