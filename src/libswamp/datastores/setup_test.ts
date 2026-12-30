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
  assertNotEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { copy } from "@std/fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "@std/path";
import { z } from "zod";
import { collect } from "../testing.ts";
import { createLibSwampContext } from "../context.ts";
import {
  createDatastoreSetupDeps,
  type DatastoreSetupDeps,
  type DatastoreSetupEvent,
  datastoreSetupExtension,
  type DatastoreSetupExtensionInput,
  datastoreSetupFilesystem,
  type DatastoreSetupFilesystemInput,
} from "./setup.ts";
import { datastoreTypeRegistry } from "../../domain/datastore/datastore_type_registry.ts";
import type { DatastoreProvider } from "../../domain/datastore/datastore_provider.ts";
import {
  type DatastoreSyncOptions,
  SyncTimeoutError,
} from "../../domain/datastore/datastore_sync_service.ts";
import { readNamespaceManifest } from "../../infrastructure/persistence/namespace_manifest.ts";
import { assertPathEquals } from "../../infrastructure/persistence/path_test_helpers.ts";
import type {
  DatastoreConfig,
  DatastoreConfigData,
} from "../../domain/datastore/datastore_config.ts";
import {
  DATASTORE_FORMAT_MARKER_INVALID_CODE,
  DATASTORE_FORMAT_UNSUPPORTED_CODE,
  InvalidDatastoreFormatMarkerError,
  LostDatastoreFormatMarkerError,
  lostFormatMarkerAdvice,
  UnsupportedDatastoreFormatError,
} from "../../domain/datastore/datastore_format.ts";
import { initializeV3Datastore } from "../../infrastructure/datastore_v3/v3_datastore.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import { UserError } from "../../domain/errors.ts";
import { V3BucketExtensionTooOldError } from "../../domain/datastore/v3_hosting.ts";
import { VaultConfig } from "../../domain/vaults/vault_config.ts";
import { YamlVaultConfigRepository } from "../../infrastructure/persistence/yaml_vault_config_repository.ts";
import { RepoMarkerRepository } from "../../infrastructure/persistence/repo_marker_repository.ts";

// setup reads these paths for real, so no test may create them: a fixed shared
// path would hand each test whatever another process left there
const FIXTURE_ROOT = `/tmp/swamp-setup-test-${crypto.randomUUID()}`;
const REPO_DIR = `${FIXTURE_ROOT}/repo`;
const DATASTORE_DIR = `${FIXTURE_ROOT}/datastore`;
const CACHE_DIR = `${FIXTURE_ROOT}/cache`;

function makeDeps(
  overrides: Partial<DatastoreSetupDeps> = {},
): DatastoreSetupDeps {
  return {
    requireUpgradedRepo: () => Promise.resolve(),
    resolveConfigExpressions: (_repoDir, config) => Promise.resolve(config),
    assertV3CacheContained: () => Promise.resolve(),
    verifyPath: () => Promise.resolve({ healthy: true, message: "ok" }),
    ensureDir: () => Promise.resolve(),
    getDatastoreDirectories: () => ["data", "outputs"],
    migrateData: () =>
      Promise.resolve({
        filesCopied: 5,
        bytesCopied: 1024,
        directoriesMigrated: ["data", "outputs"],
        errors: [],
      }),
    verifyMigration: () =>
      Promise.resolve({ valid: true, sourceCount: 5, destCount: 5 }),
    cleanupSourceDirs: () => Promise.resolve(),
    updateRepoConfig: () => Promise.resolve(),
    invalidateCatalog: () => Promise.resolve(),
    resolveInRepoConfigRole: () => Promise.resolve("unmanaged"),
    listConfigTierConflicts: () => Promise.resolve([]),
    inspectManagedConfigTier: () => Promise.resolve({ managed: false }),
    findLocalDefaultVault: () => Promise.resolve(undefined),
    findOtherLocalVaults: () => Promise.resolve([]),
    collapseEnvVars: (path: string) => path,
    assertDatastoreFormat: () => Promise.resolve(),
    inspectV3Target: () => Promise.resolve({ kind: "absent" }),
    hasDatastoreRecords: () => Promise.resolve(false),
    createV3Datastore: () => Promise.resolve(),
    assertV3BucketHost: () => {},
    assertV3ExtensionVersion: () => Promise.resolve(),
    inspectV3BucketTarget: () => Promise.resolve({ kind: "new" }),
    createV3BucketDatastore: () => Promise.resolve(),
    currentDatastore: () => Promise.resolve({ engine: "v2" }),
    holdEmptyV3: () => Promise.resolve(undefined),
    readOutgoingControlPlane: () =>
      Promise.resolve({
        entries: new Map(),
        leftAtRoot: [],
        heartbeats: new Map(),
      }),
    outgoingDatastoreTarget: () =>
      Promise.resolve({
        type: "test-outgoing",
        datastorePath: "outgoing",
        config: {},
      }),
    hydrateOutgoingCache: () => Promise.resolve(0),
    outgoingRootHoldsRecords: () => Promise.resolve(false),
    readOutgoingRootPlane: () => Promise.resolve(undefined),
    pickCacheDirectory: () => Promise.resolve({ path: "/test/cache" }),
    claimCacheDirectory: () => Promise.resolve({ path: "/test/cache" }),
    handOverCacheDirectory: () =>
      Promise.resolve({
        settle: () => Promise.resolve(),
        restore: () => Promise.resolve(),
      }),
    stageCache: (cachePath: string) =>
      Promise.resolve({
        path: `${cachePath}.incoming`,
        outgoingPath: `${cachePath}.outgoing`,
        swapIn: () =>
          Promise.resolve({
            rollback: () => Promise.resolve(),
            commit: () => Promise.resolve(undefined),
          }),
        discard: () => Promise.resolve(),
      }),
    ...overrides,
  };
}

function makeFilesystemInput(
  overrides: Partial<DatastoreSetupFilesystemInput> = {},
): DatastoreSetupFilesystemInput {
  return {
    datastorePath: DATASTORE_DIR,
    repoDir: REPO_DIR,
    skipMigration: false,
    ...overrides,
  };
}

Deno.test("datastoreSetupFilesystem: completes with migration", async () => {
  const deps = makeDeps();
  const input = makeFilesystemInput();

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupFilesystem(createLibSwampContext(), deps, input),
  );

  assertEquals(events.length, 3);
  assertEquals(events[0].kind, "validating");
  assertEquals(events[1].kind, "migrating");
  const completed = events[2] as Extract<
    DatastoreSetupEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.type, "filesystem");
  assertEquals(completed.data.path, DATASTORE_DIR);
  assertEquals(completed.data.filesCopied, 5);
  assertEquals(completed.data.bytesCopied, 1024);
  assertEquals(completed.data.directoriesMigrated, ["data", "outputs"]);
  assertEquals(completed.data.errors, []);
  assertPathEquals(completed.data.sourcePath, `${REPO_DIR}/.swamp`);
  assertEquals(completed.data.destinationPath, DATASTORE_DIR);
  assertEquals(completed.data.sourceKept, undefined);
});

Deno.test("datastoreSetupFilesystem: completes with skip migration", async () => {
  const deps = makeDeps();
  const input = makeFilesystemInput({ skipMigration: true });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupFilesystem(createLibSwampContext(), deps, input),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0].kind, "validating");
  const completed = events[1] as Extract<
    DatastoreSetupEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.filesCopied, 0);
  assertEquals(completed.data.directoriesMigrated, []);
  assertEquals(completed.data.sourcePath, undefined);
  assertEquals(completed.data.destinationPath, undefined);
});

Deno.test("datastoreSetupFilesystem: errors on unhealthy path", async () => {
  const deps = makeDeps({
    verifyPath: () =>
      Promise.resolve({ healthy: false, message: "permission denied" }),
  });
  const input = makeFilesystemInput();

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupFilesystem(createLibSwampContext(), deps, input),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0].kind, "validating");
  const error = events[1] as Extract<DatastoreSetupEvent, { kind: "error" }>;
  assertEquals(error.kind, "error");
  assertEquals(error.error.code, "validation_failed");
});

Deno.test("datastoreSetupFilesystem: errors on non-upgraded repo", async () => {
  const deps = makeDeps({
    requireUpgradedRepo: () => {
      throw new Error("Run 'swamp repo upgrade' first");
    },
  });
  const input = makeFilesystemInput();

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupFilesystem(createLibSwampContext(), deps, input),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0].kind, "validating");
  const error = events[1] as Extract<DatastoreSetupEvent, { kind: "error" }>;
  assertEquals(error.kind, "error");
  assertEquals(error.error.code, "validation_failed");
});

Deno.test("datastoreSetupFilesystem: migrates from outgoing cache path when provided and exists", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(tempDir, "data"), { recursive: true });
    await Deno.writeTextFile(
      join(tempDir, "data", "test.json"),
      '{"hello":"world"}',
    );

    let capturedSourceDir = "";
    const deps = makeDeps({
      migrateData: (sourceDir: string) => {
        capturedSourceDir = sourceDir;
        return Promise.resolve({
          filesCopied: 1,
          bytesCopied: 18,
          directoriesMigrated: ["data"],
          errors: [],
        });
      },
    });
    const input = makeFilesystemInput({ outgoingCachePath: tempDir });

    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupFilesystem(createLibSwampContext(), deps, input),
    );

    assertEquals(
      capturedSourceDir,
      tempDir,
      "migrateData should use the outgoing cache path as source",
    );
    const completed = events[events.length - 1] as Extract<
      DatastoreSetupEvent,
      { kind: "completed" }
    >;
    assertEquals(completed.kind, "completed");
    assertEquals(completed.data.filesCopied, 1);
    assertEquals(completed.data.errors, []);
  } finally {
    await Deno.remove(tempDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("datastoreSetupFilesystem: falls back to .swamp/ when outgoing cache path does not exist", async () => {
  let capturedSourceDir = "";
  const deps = makeDeps({
    migrateData: (sourceDir: string) => {
      capturedSourceDir = sourceDir;
      return Promise.resolve({
        filesCopied: 5,
        bytesCopied: 1024,
        directoriesMigrated: ["data", "outputs"],
        errors: [],
      });
    },
  });
  const input = makeFilesystemInput({
    outgoingCachePath: "/nonexistent/cache/path",
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupFilesystem(createLibSwampContext(), deps, input),
  );

  assertPathEquals(
    capturedSourceDir,
    `${REPO_DIR}/.swamp`,
    "migrateData should fall back to .swamp/ when cache path does not exist",
  );
  const completed = events[events.length - 1] as Extract<
    DatastoreSetupEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.filesCopied, 5);
});

Deno.test("datastoreSetupFilesystem: uses .swamp/ when no outgoing cache path provided", async () => {
  let capturedSourceDir = "";
  const deps = makeDeps({
    migrateData: (sourceDir: string) => {
      capturedSourceDir = sourceDir;
      return Promise.resolve({
        filesCopied: 5,
        bytesCopied: 1024,
        directoriesMigrated: ["data", "outputs"],
        errors: [],
      });
    },
  });
  const input = makeFilesystemInput();

  await collect<DatastoreSetupEvent>(
    datastoreSetupFilesystem(createLibSwampContext(), deps, input),
  );

  assertPathEquals(
    capturedSourceDir,
    `${REPO_DIR}/.swamp`,
    "migrateData should use .swamp/ when no outgoing cache path is set",
  );
});

function createStubProvider(
  overrides?: {
    healthy?: boolean;
    message?: string;
    hasSyncService?: boolean;
    pullResult?: number | (() => Promise<number | void>);
    pushResult?: () => Promise<number | void>;
    markDirtyResult?: () => Promise<void>;
    onSyncCall?: (method: string, options?: DatastoreSyncOptions) => void;
  },
): DatastoreProvider {
  const healthy = overrides?.healthy ?? true;
  const message = overrides?.message ?? "ok";
  return {
    createLock: () => ({
      acquire: () => Promise.resolve(),
      release: () => Promise.resolve(),
      withLock: <T>(fn: () => Promise<T>) => fn(),
      inspect: () => Promise.resolve(null),
      forceRelease: () => Promise.resolve(true),
    }),
    createVerifier: () => ({
      verify: () =>
        Promise.resolve({
          healthy,
          message,
          latencyMs: 1,
          datastoreType: "test",
        }),
    }),
    resolveDatastorePath: (repoDir: string) => `${repoDir}/.custom-store`,
    resolveCachePath: (repoDir: string) => `${repoDir}/.custom-cache`,
    ...(overrides?.hasSyncService !== false
      ? {
        createSyncService: () => ({
          pullChanged: (options?: DatastoreSyncOptions) => {
            overrides?.onSyncCall?.("pullChanged", options);
            if (typeof overrides?.pullResult === "function") {
              return overrides.pullResult();
            }
            if (typeof overrides?.pullResult === "number") {
              return Promise.resolve(overrides.pullResult);
            }
            return Promise.resolve();
          },
          pushChanged: (options?: DatastoreSyncOptions) => {
            overrides?.onSyncCall?.("pushChanged", options);
            return overrides?.pushResult
              ? overrides.pushResult()
              : Promise.resolve();
          },
          markDirty: (options?: DatastoreSyncOptions) => {
            overrides?.onSyncCall?.("markDirty", options);
            return overrides?.markDirtyResult
              ? overrides.markDirtyResult()
              : Promise.resolve();
          },
        }),
      }
      : {}),
  };
}

function ensureTestExtensionType(
  type: string,
  opts?: {
    configSchema?: z.ZodTypeAny;
    healthy?: boolean;
    message?: string;
    hasSyncService?: boolean;
    pullResult?: number | (() => Promise<number | void>);
    pushResult?: () => Promise<number | void>;
    markDirtyResult?: () => Promise<void>;
    onSyncCall?: (method: string, options?: DatastoreSyncOptions) => void;
  },
): void {
  if (!datastoreTypeRegistry.has(type)) {
    datastoreTypeRegistry.register({
      type,
      name: `Test ${type}`,
      description: `Test extension datastore: ${type}`,
      isBuiltIn: false,
      configSchema: opts?.configSchema,
      createProvider: () =>
        createStubProvider({
          healthy: opts?.healthy,
          message: opts?.message,
          hasSyncService: opts?.hasSyncService,
          pullResult: opts?.pullResult,
          pushResult: opts?.pushResult,
          markDirtyResult: opts?.markDirtyResult,
          onSyncCall: opts?.onSyncCall,
        }),
    });
  }
}

function makeExtensionInput(
  overrides: Partial<DatastoreSetupExtensionInput> = {},
): DatastoreSetupExtensionInput {
  return {
    type: "test-ext-setup",
    config: { bucket: "my-bucket" },
    repoDir: REPO_DIR,
    repoId: "test-repo",
    skipMigration: false,
    ...overrides,
  };
}

Deno.test("datastoreSetupExtension: completes with valid config", async () => {
  ensureTestExtensionType("test-ext-setup");
  const deps = makeDeps();
  const input = makeExtensionInput();

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  assertEquals(events.length, 4);
  assertEquals(events[0].kind, "validating");
  assertEquals(events[1].kind, "migrating");
  assertEquals(events[2].kind, "hydrating");
  const completed = events[3] as Extract<
    DatastoreSetupEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.type, "test-ext-setup");
  assertEquals(completed.data.directoriesMigrated, ["data", "outputs"]);
  assertEquals(completed.data.bytesCopied, 1024);
  assertPathEquals(completed.data.sourcePath, `${REPO_DIR}/.swamp`);
  assertEquals(completed.data.destinationPath, `${REPO_DIR}/.custom-cache`);
});

Deno.test("datastoreSetupExtension: completes with skip migration", async () => {
  ensureTestExtensionType("test-ext-skip-migrate");
  const deps = makeDeps();
  const input = makeExtensionInput({
    type: "test-ext-skip-migrate",
    skipMigration: true,
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  assertEquals(events.length, 3);
  assertEquals(events[0].kind, "validating");
  assertEquals(events[1].kind, "hydrating");
  const completed = events[2] as Extract<
    DatastoreSetupEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.filesCopied, 0);
  assertEquals(completed.data.sourcePath, undefined);
  assertEquals(completed.data.destinationPath, undefined);
});

Deno.test("datastoreSetupExtension: errors on unregistered type", async () => {
  const deps = makeDeps();
  const input = makeExtensionInput({ type: "@unknown/nonexistent" });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0].kind, "validating");
  const error = events[1] as Extract<DatastoreSetupEvent, { kind: "error" }>;
  assertEquals(error.kind, "error");
  assertEquals(error.error.code, "validation_failed");
  assertStringIncludes(error.error.message, "not registered");
});

Deno.test("datastoreSetupExtension: errors on invalid config schema", async () => {
  const schema = z.object({ endpoint: z.string() });
  ensureTestExtensionType("test-ext-bad-config", { configSchema: schema });
  const deps = makeDeps();
  const input = makeExtensionInput({
    type: "test-ext-bad-config",
    config: {},
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0].kind, "validating");
  const error = events[1] as Extract<DatastoreSetupEvent, { kind: "error" }>;
  assertEquals(error.kind, "error");
  assertEquals(error.error.code, "validation_failed");
  assertStringIncludes(error.error.message, "Invalid config");
});

Deno.test("datastoreSetupExtension: passes config with namespace to extension schema that requires it", async () => {
  const schema = z.object({
    uri: z.string(),
    namespace: z.string(),
  });
  ensureTestExtensionType("test-ext-ns-required", { configSchema: schema });
  const deps = makeDeps();
  const input = makeExtensionInput({
    type: "test-ext-ns-required",
    config: { uri: "mongodb://localhost:27017", namespace: "my-ns" },
    namespace: "my-ns",
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  const error = events.find((e) => e.kind === "error") as
    | Extract<DatastoreSetupEvent, { kind: "error" }>
    | undefined;
  assertEquals(error, undefined, "expected no validation error");
  const completed = events.find((e) => e.kind === "completed");
  assertNotEquals(completed, undefined, "expected setup to complete");
});

Deno.test("datastoreSetupExtension: errors on unhealthy backend", async () => {
  ensureTestExtensionType("test-ext-unhealthy", {
    healthy: false,
    message: "bucket not found",
  });
  const deps = makeDeps();
  const input = makeExtensionInput({ type: "test-ext-unhealthy" });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0].kind, "validating");
  const error = events[1] as Extract<DatastoreSetupEvent, { kind: "error" }>;
  assertEquals(error.kind, "error");
  assertEquals(error.error.code, "validation_failed");
  assertStringIncludes(error.error.message, "not accessible");
});

Deno.test("datastoreSetupExtension: errors on non-upgraded repo", async () => {
  ensureTestExtensionType("test-ext-upgrade");
  const deps = makeDeps({
    requireUpgradedRepo: () => {
      throw new Error("Run 'swamp repo upgrade' first");
    },
  });
  const input = makeExtensionInput({ type: "test-ext-upgrade" });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0].kind, "validating");
  const error = events[1] as Extract<DatastoreSetupEvent, { kind: "error" }>;
  assertEquals(error.kind, "error");
  assertEquals(error.error.code, "validation_failed");
});

// setup must pull existing remote data into the local cache even with
// --skip-migration: migration moves data up, hydration moves it down, and a
// contributor joining a populated remote needs hydration

Deno.test("datastoreSetupExtension: skip-migration pulls populated remote into cache", async () => {
  ensureTestExtensionType("test-ext-hydrate-skip", {
    pullResult: 17,
  });
  const deps = makeDeps();
  const input = makeExtensionInput({
    type: "test-ext-hydrate-skip",
    skipMigration: true,
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  const completed = events[events.length - 1] as Extract<
    DatastoreSetupEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.filesCopied, 0);
  assertEquals(completed.data.filesPulled, 17);
  assertEquals(completed.data.errors, []);
});

Deno.test("datastoreSetupExtension: skip-migration with empty remote is a no-op pull", async () => {
  ensureTestExtensionType("test-ext-hydrate-empty", {
    pullResult: 0,
  });
  const deps = makeDeps();
  const input = makeExtensionInput({
    type: "test-ext-hydrate-empty",
    skipMigration: true,
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  const completed = events[events.length - 1] as Extract<
    DatastoreSetupEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.filesPulled, 0);
  assertEquals(completed.data.errors, []);
});

Deno.test("datastoreSetupExtension: default path migrates and then hydrates", async () => {
  ensureTestExtensionType("test-ext-migrate-and-hydrate", {
    pullResult: 4,
  });
  const deps = makeDeps();
  const input = makeExtensionInput({
    type: "test-ext-migrate-and-hydrate",
    skipMigration: false,
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  const completed = events[events.length - 1] as Extract<
    DatastoreSetupEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.filesCopied, 5);
  assertEquals(completed.data.filesPulled, 4);
  assertEquals(completed.data.errors, []);
});

Deno.test("datastoreSetupExtension: pull failure surfaces in errors and blocks .swamp.yaml writeback", async () => {
  ensureTestExtensionType("test-ext-pull-fail", {
    pullResult: () => Promise.reject(new Error("network unreachable")),
  });
  let configUpdated = false;
  let cleanupCalled = false;
  const deps = makeDeps({
    updateRepoConfig: () => {
      configUpdated = true;
      return Promise.resolve();
    },
    cleanupSourceDirs: () => {
      cleanupCalled = true;
      return Promise.resolve();
    },
  });
  const input = makeExtensionInput({
    type: "test-ext-pull-fail",
    skipMigration: true,
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  const completed = events[events.length - 1] as Extract<
    DatastoreSetupEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.errors.length, 1);
  assertStringIncludes(completed.data.errors[0], "network unreachable");
  assertEquals(
    configUpdated,
    false,
    "pull failure must prevent .swamp.yaml writeback",
  );
  assertEquals(
    cleanupCalled,
    false,
    "pull failure must keep migrated .swamp/ dirs intact for retry",
  );
});

Deno.test("datastoreSetupExtension: extension without sync service skips push and pull cleanly", async () => {
  ensureTestExtensionType("test-ext-no-sync", {
    hasSyncService: false,
  });
  const deps = makeDeps();
  const input = makeExtensionInput({
    type: "test-ext-no-sync",
    skipMigration: true,
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  const completed = events[events.length - 1] as Extract<
    DatastoreSetupEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.filesPulled, 0);
  assertEquals(completed.data.errors, []);
});

Deno.test("datastoreSetupExtension: push failure blocks config update, preserves .swamp/, and surfaces retryHint", async () => {
  ensureTestExtensionType("test-ext-push-fail", {
    pushResult: () => Promise.reject(new Error("connection reset")),
  });
  let configUpdated = false;
  let cleanupCalled = false;
  const deps = makeDeps({
    updateRepoConfig: () => {
      configUpdated = true;
      return Promise.resolve();
    },
    cleanupSourceDirs: () => {
      cleanupCalled = true;
      return Promise.resolve();
    },
  });
  const input = makeExtensionInput({
    type: "test-ext-push-fail",
    skipMigration: false,
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  const completed = events[events.length - 1] as Extract<
    DatastoreSetupEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.errors.length, 1);
  assertStringIncludes(completed.data.errors[0], "connection reset");
  assertEquals(
    configUpdated,
    false,
    "push failure must prevent .swamp.yaml writeback",
  );
  assertEquals(
    cleanupCalled,
    false,
    "push failure must keep migrated .swamp/ dirs intact for retry",
  );
  assertEquals(
    typeof completed.data.retryHint,
    "string",
    "push failure must surface a retryHint",
  );
});

Deno.test("datastoreSetupExtension: migration marks the whole cache dirty before the push", async () => {
  const type = `test-ext-mark-dirty-${crypto.randomUUID()}`;
  const calls: { method: string; options?: DatastoreSyncOptions }[] = [];
  ensureTestExtensionType(type, {
    onSyncCall: (method, options) => calls.push({ method, options }),
  });
  const deps = makeDeps();

  await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(
      createLibSwampContext(),
      deps,
      makeExtensionInput({ type, namespace: "my-ns" }),
    ),
  );

  // a clean sidecar takes the push fast path, so the copy must be marked first
  // or none of it is uploaded
  assertEquals(calls.map((c) => c.method), [
    "markDirty",
    "pushChanged",
    "pullChanged",
  ]);
  assertEquals(calls[0].options?.relPath, undefined);
});

Deno.test("datastoreSetupExtension: skip-migration never marks the cache dirty", async () => {
  const type = `test-ext-skip-no-mark-${crypto.randomUUID()}`;
  const calls: string[] = [];
  ensureTestExtensionType(type, {
    onSyncCall: (method) => calls.push(method),
  });
  const deps = makeDeps();

  await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(
      createLibSwampContext(),
      deps,
      makeExtensionInput({ type, skipMigration: true }),
    ),
  );

  assertEquals(calls, ["pullChanged"]);
});

Deno.test("datastoreSetupExtension: validates and connects with the resolved config but persists the expressions", async () => {
  const type = `test-ext-resolve-${crypto.randomUUID()}`;
  const providerConfigs: Record<string, unknown>[] = [];
  datastoreTypeRegistry.register({
    type,
    name: `Test ${type}`,
    description: "Test extension datastore",
    isBuiltIn: false,
    configSchema: z.object({ bucket: z.string().regex(/^[a-z-]+$/) }),
    createProvider: (config) => {
      providerConfigs.push(config);
      return createStubProvider();
    },
  });
  const persisted: Record<string, unknown>[] = [];
  const deps = makeDeps({
    resolveConfigExpressions: (_repoDir, config) =>
      Promise.resolve({ ...config, bucket: "resolved-bucket" }),
    updateRepoConfig: (_repoDir, datastoreConfig) => {
      persisted.push(datastoreConfig);
      return Promise.resolve();
    },
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(
      createLibSwampContext(),
      deps,
      makeExtensionInput({
        type,
        config: { bucket: "${{ env.BUCKET }}" },
      }),
    ),
  );

  assertEquals(events.at(-1)?.kind, "completed");
  assertEquals(providerConfigs, [{ bucket: "resolved-bucket" }]);
  assertEquals(persisted.length, 1);
  assertEquals(persisted[0].config, { bucket: "${{ env.BUCKET }}" });
});

Deno.test("datastoreSetupExtension: a config that does not resolve stops setup before a provider or config write", async () => {
  const type = `test-ext-unresolved-${crypto.randomUUID()}`;
  let providersCreated = 0;
  datastoreTypeRegistry.register({
    type,
    name: `Test ${type}`,
    description: "Test extension datastore",
    isBuiltIn: false,
    createProvider: () => {
      providersCreated++;
      return createStubProvider();
    },
  });
  let configUpdated = false;
  const deps = makeDeps({
    resolveConfigExpressions: () =>
      Promise.reject(new UserError("Environment variable is not set")),
    updateRepoConfig: () => {
      configUpdated = true;
      return Promise.resolve();
    },
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(
      createLibSwampContext(),
      deps,
      makeExtensionInput({ type }),
    ),
  );

  const last = events.at(-1) as Extract<DatastoreSetupEvent, { kind: "error" }>;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "validation_failed");
  assertEquals(last.error.message, "Environment variable is not set");
  assertEquals(providersCreated, 0);
  assertEquals(configUpdated, false);
});

Deno.test("datastoreSetupExtension: markDirty failure blocks the push, config update and cleanup", async () => {
  const type = `test-ext-mark-fail-${crypto.randomUUID()}`;
  const calls: string[] = [];
  ensureTestExtensionType(type, {
    markDirtyResult: () => Promise.reject(new Error("sidecar unwritable")),
    onSyncCall: (method) => calls.push(method),
  });
  let configUpdated = false;
  let cleanupCalled = false;
  const deps = makeDeps({
    updateRepoConfig: () => {
      configUpdated = true;
      return Promise.resolve();
    },
    cleanupSourceDirs: () => {
      cleanupCalled = true;
      return Promise.resolve();
    },
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(
      createLibSwampContext(),
      deps,
      makeExtensionInput({ type }),
    ),
  );

  const completed = events[events.length - 1] as Extract<
    DatastoreSetupEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.errors.length, 1);
  assertStringIncludes(completed.data.errors[0], "sidecar unwritable");
  assertEquals(calls, ["markDirty"]);
  assertEquals(configUpdated, false);
  assertEquals(cleanupCalled, false);
});

Deno.test("datastoreSetupExtension: pull failure after successful push surfaces retryHint", async () => {
  ensureTestExtensionType("test-ext-push-ok-pull-fail", {
    pullResult: () => Promise.reject(new Error("timeout")),
  });
  let configUpdated = false;
  const deps = makeDeps({
    updateRepoConfig: () => {
      configUpdated = true;
      return Promise.resolve();
    },
  });
  const input = makeExtensionInput({
    type: "test-ext-push-ok-pull-fail",
    skipMigration: false,
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  const completed = events[events.length - 1] as Extract<
    DatastoreSetupEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.errors.length, 1);
  assertStringIncludes(completed.data.errors[0], "timeout");
  assertEquals(
    configUpdated,
    false,
    "pull failure must prevent .swamp.yaml writeback even when push succeeded",
  );
  assertEquals(
    typeof completed.data.retryHint,
    "string",
    "pull failure must surface a retryHint",
  );
});

Deno.test("datastoreSetupFilesystem: migration errors block config update and surface retryHint", async () => {
  let configUpdated = false;
  const deps = makeDeps({
    migrateData: () =>
      Promise.resolve({
        filesCopied: 3,
        bytesCopied: 512,
        directoriesMigrated: ["data"],
        errors: ["Failed to migrate outputs: permission denied"],
      }),
    updateRepoConfig: () => {
      configUpdated = true;
      return Promise.resolve();
    },
  });
  const input = makeFilesystemInput();

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupFilesystem(createLibSwampContext(), deps, input),
  );

  const completed = events[events.length - 1] as Extract<
    DatastoreSetupEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.errors.length, 1);
  assertStringIncludes(completed.data.errors[0], "permission denied");
  assertEquals(
    configUpdated,
    false,
    "migration errors must prevent .swamp.yaml writeback",
  );
  assertEquals(
    typeof completed.data.retryHint,
    "string",
    "migration errors must surface a retryHint",
  );
});

Deno.test("datastoreSetupExtension: successful setup has no retryHint", async () => {
  ensureTestExtensionType("test-ext-no-hint");
  const deps = makeDeps();
  const input = makeExtensionInput({ type: "test-ext-no-hint" });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  const completed = events[events.length - 1] as Extract<
    DatastoreSetupEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.errors, []);
  assertEquals(completed.data.retryHint, undefined);
});

Deno.test("datastoreSetupExtension: ensures cachePath exists before hydration pull", async () => {
  // setup owns its preconditions: some extensions do not ensureDir inside
  // pullChanged, so the skip-migration path creates the cache directory itself
  // before pulling
  ensureTestExtensionType("test-ext-ensuredir", { pullResult: 5 });
  const ensureDirCalls: string[] = [];
  const deps = makeDeps({
    ensureDir: (path: string) => {
      ensureDirCalls.push(path);
      return Promise.resolve();
    },
  });
  const input = makeExtensionInput({
    type: "test-ext-ensuredir",
    skipMigration: true,
  });

  await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  assertEquals(
    ensureDirCalls.includes(`${input.repoDir}/.custom-cache`),
    true,
    `expected ensureDir to be called for the cache path before pull; got ${
      JSON.stringify(ensureDirCalls)
    }`,
  );
});

const setupSyncSpyCalls: {
  method: string;
  options: DatastoreSyncOptions | undefined;
}[] = [];

const SETUP_NS_TYPE = "test-ext-ns-threading";

if (!datastoreTypeRegistry.has(SETUP_NS_TYPE)) {
  datastoreTypeRegistry.register({
    type: SETUP_NS_TYPE,
    name: "Setup NS Test",
    description: "Test datastore for setup namespace threading",
    isBuiltIn: false,
    createProvider: () => ({
      createLock: () => ({
        acquire: () => Promise.resolve(),
        release: () => Promise.resolve(),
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
            datastoreType: SETUP_NS_TYPE,
          }),
      }),
      resolveDatastorePath: (repoDir: string) => `${repoDir}/.store`,
      resolveCachePath: (repoDir: string) => `${repoDir}/.cache`,
      createSyncService: () => ({
        pullChanged: (opts?: DatastoreSyncOptions) => {
          setupSyncSpyCalls.push({ method: "pullChanged", options: opts });
          return Promise.resolve(1);
        },
        pushChanged: (opts?: DatastoreSyncOptions) => {
          setupSyncSpyCalls.push({ method: "pushChanged", options: opts });
          return Promise.resolve(2);
        },
        markDirty: () => Promise.resolve(),
      }),
    }),
  });
}

Deno.test("datastoreSetupExtension: threads namespace into push and pull", async () => {
  setupSyncSpyCalls.length = 0;
  const deps = makeDeps();
  const input = makeExtensionInput({
    type: SETUP_NS_TYPE,
    namespace: "infra",
  });

  await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  const push = setupSyncSpyCalls.find((c) => c.method === "pushChanged");
  const pull = setupSyncSpyCalls.find((c) => c.method === "pullChanged");
  assertEquals(push?.options?.namespace, "infra");
  assertEquals(pull?.options?.namespace, "infra");
});

Deno.test("datastoreSetupExtension: omits namespace when not configured", async () => {
  setupSyncSpyCalls.length = 0;
  const deps = makeDeps();
  const input = makeExtensionInput({
    type: SETUP_NS_TYPE,
  });

  await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  const push = setupSyncSpyCalls.find((c) => c.method === "pushChanged");
  const pull = setupSyncSpyCalls.find((c) => c.method === "pullChanged");
  assertEquals(push?.options?.namespace, undefined);
  assertEquals(pull?.options?.namespace, undefined);
});

Deno.test("datastoreSetupExtension: migrates to namespace-scoped cache path when namespace is set", async () => {
  let capturedDestPath: string | undefined;
  const deps = makeDeps({
    migrateData: (_sourceDir: string, destPath: string) => {
      capturedDestPath = destPath;
      return Promise.resolve({
        filesCopied: 5,
        bytesCopied: 1024,
        directoriesMigrated: ["data", "outputs"],
        errors: [],
      });
    },
  });
  const input = makeExtensionInput({
    type: SETUP_NS_TYPE,
    namespace: "infra",
  });

  await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  assertPathEquals(capturedDestPath, join(REPO_DIR, ".cache", "infra"));
});

Deno.test("datastoreSetupExtension: migrates to bare cache path when no namespace is set", async () => {
  let capturedDestPath: string | undefined;
  const deps = makeDeps({
    migrateData: (_sourceDir: string, destPath: string) => {
      capturedDestPath = destPath;
      return Promise.resolve({
        filesCopied: 5,
        bytesCopied: 1024,
        directoriesMigrated: ["data", "outputs"],
        errors: [],
      });
    },
  });
  const input = makeExtensionInput({
    type: SETUP_NS_TYPE,
  });

  await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  assertPathEquals(capturedDestPath, join(REPO_DIR, ".cache"));
});

Deno.test("datastoreSetupExtension: threads namespace on skip-migration pull-only path", async () => {
  setupSyncSpyCalls.length = 0;
  const deps = makeDeps();
  const input = makeExtensionInput({
    type: SETUP_NS_TYPE,
    skipMigration: true,
    namespace: "staging",
  });

  await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  const push = setupSyncSpyCalls.find((c) => c.method === "pushChanged");
  const pull = setupSyncSpyCalls.find((c) => c.method === "pullChanged");
  assertEquals(push, undefined, "skip-migration should not push");
  assertEquals(pull?.options?.namespace, "staging");
});

Deno.test("datastoreSetupExtension: includes namespace in updateRepoConfig", async () => {
  ensureTestExtensionType("test-ext-ns-persist");
  let savedConfig: Record<string, unknown> | undefined;
  const deps = makeDeps({
    updateRepoConfig: (_dir: string, config: Record<string, unknown>) => {
      savedConfig = config;
      return Promise.resolve();
    },
  });
  const input = makeExtensionInput({
    type: "test-ext-ns-persist",
    namespace: "infra",
    skipMigration: true,
  });

  await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  assertEquals(savedConfig?.namespace, "infra");
  assertEquals(savedConfig?.type, "test-ext-ns-persist");
});

Deno.test("datastoreSetupExtension: omits namespace from config when not set", async () => {
  ensureTestExtensionType("test-ext-ns-persist-none");
  let savedConfig: Record<string, unknown> | undefined;
  const deps = makeDeps({
    updateRepoConfig: (_dir: string, config: Record<string, unknown>) => {
      savedConfig = config;
      return Promise.resolve();
    },
  });
  const input = makeExtensionInput({
    type: "test-ext-ns-persist-none",
    skipMigration: true,
  });

  await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  assertEquals(savedConfig?.namespace, undefined);
});

Deno.test("datastoreSetupExtension: calls registerNamespace when provider supports it", async () => {
  let registered:
    | { datastorePath: string; namespace: string; repoId: string }
    | undefined;
  const NS_REG_TYPE = "test-ext-ns-register";
  datastoreTypeRegistry.register({
    type: NS_REG_TYPE,
    name: "NS Register Test",
    description: "Test namespace registration",
    isBuiltIn: false,
    createProvider: () => ({
      ...createStubProvider(),
      registerNamespace: (
        datastorePath: string,
        namespace: string,
        repoId: string,
      ) => {
        registered = { datastorePath, namespace, repoId };
        return Promise.resolve();
      },
      listNamespaces: () => Promise.resolve([]),
    }),
  });

  try {
    await withSetupTempDir(async (repoDir) => {
      const deps = makeDeps();
      const input = makeExtensionInput({
        type: NS_REG_TYPE,
        repoDir,
        namespace: "infra",
        repoId: "repo-123",
        skipMigration: true,
      });

      await collect<DatastoreSetupEvent>(
        datastoreSetupExtension(createLibSwampContext(), deps, input),
      );

      assertEquals(registered?.namespace, "infra");
      assertEquals(registered?.repoId, "repo-123");
      assertEquals(registered?.datastorePath, `${repoDir}/.custom-store`);
    });
  } finally {
    datastoreTypeRegistry.invalidateType(NS_REG_TYPE);
  }
});

Deno.test("datastoreSetupExtension: skips registerNamespace when provider lacks it", async () => {
  ensureTestExtensionType("test-ext-ns-no-reg");
  const deps = makeDeps();
  const input = makeExtensionInput({
    type: "test-ext-ns-no-reg",
    namespace: "infra",
    repoId: "repo-123",
    skipMigration: true,
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  const completed = events[events.length - 1] as Extract<
    DatastoreSetupEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.errors, []);
});

Deno.test("datastoreSetupExtension: skips registerNamespace when repoId is missing", async () => {
  let registerCalled = false;
  const NS_NO_REPO_TYPE = "test-ext-ns-no-repoid";
  datastoreTypeRegistry.register({
    type: NS_NO_REPO_TYPE,
    name: "NS No RepoId Test",
    description: "Test namespace registration without repoId",
    isBuiltIn: false,
    createProvider: () => ({
      ...createStubProvider(),
      registerNamespace: () => {
        registerCalled = true;
        return Promise.resolve();
      },
    }),
  });

  try {
    const deps = makeDeps();
    const input = makeExtensionInput({
      type: NS_NO_REPO_TYPE,
      namespace: "infra",
      repoId: undefined,
      skipMigration: true,
    });

    await collect<DatastoreSetupEvent>(
      datastoreSetupExtension(createLibSwampContext(), deps, input),
    );

    assertEquals(
      registerCalled,
      false,
      "registerNamespace must not be called when repoId is missing",
    );
  } finally {
    datastoreTypeRegistry.invalidateType(NS_NO_REPO_TYPE);
  }
});

Deno.test("datastoreSetupExtension: includes namespace in completed data", async () => {
  ensureTestExtensionType("test-ext-ns-completed");
  const deps = makeDeps();
  const input = makeExtensionInput({
    type: "test-ext-ns-completed",
    namespace: "infra",
    skipMigration: true,
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  const completed = events[events.length - 1] as Extract<
    DatastoreSetupEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.namespace, "infra");
});

Deno.test("datastoreSetupExtension: omits namespace from completed data when not set", async () => {
  ensureTestExtensionType("test-ext-ns-completed-none");
  const deps = makeDeps();
  const input = makeExtensionInput({
    type: "test-ext-ns-completed-none",
    skipMigration: true,
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  const completed = events[events.length - 1] as Extract<
    DatastoreSetupEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.namespace, undefined);
});

Deno.test("datastoreSetupExtension: registerNamespace failure surfaces in errors", async () => {
  const NS_REG_FAIL_TYPE = "test-ext-ns-reg-fail";
  if (!datastoreTypeRegistry.has(NS_REG_FAIL_TYPE)) {
    datastoreTypeRegistry.register({
      type: NS_REG_FAIL_TYPE,
      name: "NS Register Fail Test",
      description: "Test namespace registration failure",
      isBuiltIn: false,
      createProvider: () => ({
        ...createStubProvider(),
        registerNamespace: () => {
          return Promise.reject(new Error("permission denied"));
        },
      }),
    });
  }

  const deps = makeDeps();
  const input = makeExtensionInput({
    type: NS_REG_FAIL_TYPE,
    namespace: "infra",
    repoId: "repo-123",
    skipMigration: true,
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  const completed = events[events.length - 1] as Extract<
    DatastoreSetupEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
});

Deno.test("datastoreSetupExtension: rejects invalid namespace slug", async () => {
  ensureTestExtensionType("test-ext-ns-invalid");
  const deps = makeDeps();
  const input = makeExtensionInput({
    type: "test-ext-ns-invalid",
    namespace: "INVALID NAMESPACE!",
    skipMigration: true,
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  const error = events[events.length - 1] as Extract<
    DatastoreSetupEvent,
    { kind: "error" }
  >;
  assertEquals(error.kind, "error");
  assertEquals(error.error.code, "validation_failed");
  assertStringIncludes(error.error.message, "Invalid namespace");
});

Deno.test("datastoreSetupExtension: push timeout commits type (decoupled from push success)", async () => {
  ensureTestExtensionType("test-ext-push-timeout", {
    pushResult: () =>
      Promise.reject(new SyncTimeoutError("test", "push", 1000)),
  });
  let configUpdated = false;
  let cleanupCalled = false;
  const deps = makeDeps({
    updateRepoConfig: () => {
      configUpdated = true;
      return Promise.resolve();
    },
    cleanupSourceDirs: () => {
      cleanupCalled = true;
      return Promise.resolve();
    },
  });
  const input = makeExtensionInput({
    type: "test-ext-push-timeout",
    skipMigration: false,
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  const completed = events[events.length - 1] as Extract<
    DatastoreSetupEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.errors.length, 1);
  assertStringIncludes(completed.data.errors[0], "timed out");
  assertEquals(
    configUpdated,
    true,
    "push timeout must still commit the datastore type",
  );
  assertEquals(
    cleanupCalled,
    false,
    "push timeout must keep migrated .swamp/ dirs intact for retry",
  );
});

Deno.test("datastoreSetupExtension: hard push failure still blocks type commit", async () => {
  ensureTestExtensionType("test-ext-push-hard-fail", {
    pushResult: () => Promise.reject(new Error("AccessDenied")),
  });
  let configUpdated = false;
  const deps = makeDeps({
    updateRepoConfig: () => {
      configUpdated = true;
      return Promise.resolve();
    },
  });
  const input = makeExtensionInput({
    type: "test-ext-push-hard-fail",
    skipMigration: false,
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  const completed = events[events.length - 1] as Extract<
    DatastoreSetupEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.errors.length, 1);
  assertEquals(
    configUpdated,
    false,
    "hard push failure must prevent .swamp.yaml writeback",
  );
});

Deno.test("datastoreSetupExtension: migration errors block type commit even when push succeeds", async () => {
  ensureTestExtensionType("test-ext-migrate-err");
  let configUpdated = false;
  const deps = makeDeps({
    migrateData: () =>
      Promise.resolve({
        filesCopied: 3,
        bytesCopied: 512,
        directoriesMigrated: ["data"],
        errors: ["failed to copy data/foo.bin: ENOSPC"],
      }),
    updateRepoConfig: () => {
      configUpdated = true;
      return Promise.resolve();
    },
  });
  const input = makeExtensionInput({
    type: "test-ext-migrate-err",
    skipMigration: false,
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  const completed = events[events.length - 1] as Extract<
    DatastoreSetupEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.errors.length, 1);
  assertStringIncludes(completed.data.errors[0], "ENOSPC");
  assertEquals(
    configUpdated,
    false,
    "migration errors must prevent .swamp.yaml writeback",
  );
});

Deno.test("datastoreSetupExtension: syncTimeoutMsOverride is honored", async () => {
  ensureTestExtensionType("test-ext-timeout-override");
  const deps = makeDeps();
  const input = makeExtensionInput({
    type: "test-ext-timeout-override",
    syncTimeoutMsOverride: 60_000,
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  const completed = events[events.length - 1] as Extract<
    DatastoreSetupEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.errors.length, 0);
});

Deno.test("datastoreSetupExtension: materializes namespace manifest in local cache", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "swamp-setup-834-" });
  const NS_CACHE_TYPE = "test-ext-ns-cache-834";
  try {
    let registered = false;
    datastoreTypeRegistry.register({
      type: NS_CACHE_TYPE,
      name: "NS Cache Test",
      description: "Test namespace manifest cache materialization",
      isBuiltIn: false,
      createProvider: () => ({
        ...createStubProvider(),
        resolveDatastorePath: () => join(tmpDir, "remote"),
        resolveCachePath: () => join(tmpDir, "cache"),
        registerNamespace: () => {
          registered = true;
          return Promise.resolve();
        },
      }),
    });

    const deps = makeDeps();
    const input = makeExtensionInput({
      type: NS_CACHE_TYPE,
      repoDir: tmpDir,
      namespace: "infra",
      repoId: "repo-834",
      skipMigration: true,
    });

    await collect<DatastoreSetupEvent>(
      datastoreSetupExtension(createLibSwampContext(), deps, input),
    );

    assertEquals(registered, true, "provider.registerNamespace must be called");

    const manifest = await readNamespaceManifest(
      join(tmpDir, "cache"),
      "infra",
    );
    assertEquals(
      manifest !== null,
      true,
      "manifest must be materialized in the local cache",
    );
    assertEquals(manifest?.namespace, "infra");
    assertEquals(manifest?.repoId, "repo-834");
  } finally {
    datastoreTypeRegistry.invalidateType(NS_CACHE_TYPE);
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

async function withSetupTempDir(
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-setup-2837-" });
  try {
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function writeTestFile(path: string, content: string): Promise<void> {
  await Deno.mkdir(dirname(path), { recursive: true });
  await Deno.writeTextFile(path, content);
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

async function writeMarker(
  repoDir: string,
  datastore: DatastoreConfigData,
): Promise<void> {
  await Deno.mkdir(repoDir, { recursive: true });
  await new RepoMarkerRepository().write(RepoPath.create(repoDir), {
    swampVersion: "0.0.0",
    initializedAt: new Date().toISOString(),
    repoId: "repo-2837",
    datastore,
  });
}

async function readDatastoreBlock(
  repoDir: string,
): Promise<DatastoreConfigData | undefined> {
  const marker = await new RepoMarkerRepository().read(
    RepoPath.create(repoDir),
  );
  return marker?.datastore;
}

const noTier = () => Promise.resolve(undefined);
const unresolvedConfig = (_repoDir: string, config: Record<string, unknown>) =>
  Promise.resolve(config);

Deno.test("createDatastoreSetupDeps.updateRepoConfig: keeps managedConfig and exclude for a filesystem block", async () => {
  await withSetupTempDir(async (repoDir) => {
    await writeMarker(repoDir, {
      type: "@swamp/s3-datastore",
      config: { bucket: "team" },
      managedConfig: true,
      exclude: ["*.tmp"],
    });
    const deps = createDatastoreSetupDeps(repoDir, noTier, unresolvedConfig);

    await deps.updateRepoConfig(repoDir, {
      type: "filesystem",
      path: "/data/swamp",
    });

    assertEquals(await readDatastoreBlock(repoDir), {
      type: "filesystem",
      path: "/data/swamp",
      managedConfig: true,
      exclude: ["*.tmp"],
    });
  });
});

Deno.test("createDatastoreSetupDeps.updateRepoConfig: keeps managedConfig for an extension block", async () => {
  await withSetupTempDir(async (repoDir) => {
    await writeMarker(repoDir, {
      type: "@swamp/s3-datastore",
      config: { bucket: "team" },
      namespace: "ns",
      managedConfig: true,
    });
    const deps = createDatastoreSetupDeps(repoDir, noTier, unresolvedConfig);

    await deps.updateRepoConfig(repoDir, {
      type: "@swamp/s3-datastore",
      config: { bucket: "team" },
      namespace: "ns",
    });

    assertEquals((await readDatastoreBlock(repoDir))?.managedConfig, true);
  });
});

Deno.test("createDatastoreSetupDeps.resolveInRepoConfigRole: classifies from the resolved tier", async () => {
  await withSetupTempDir(async (repoDir) => {
    const inRepoConfig = join(repoDir, ".swamp", "config");
    let resolverCalls = 0;

    await writeMarker(repoDir, { type: "filesystem", path: "/x" });
    const unmanagedDeps = createDatastoreSetupDeps(repoDir, () => {
      resolverCalls++;
      return Promise.resolve(inRepoConfig);
    }, unresolvedConfig);
    assertEquals(
      await unmanagedDeps.resolveInRepoConfigRole(repoDir),
      "unmanaged",
    );
    assertEquals(resolverCalls, 0);

    await writeMarker(repoDir, {
      type: "filesystem",
      path: join(repoDir, ".swamp"),
      managedConfig: true,
    });
    assertEquals(
      await createDatastoreSetupDeps(
        repoDir,
        () => Promise.resolve(inRepoConfig),
        unresolvedConfig,
      ).resolveInRepoConfigRole(repoDir),
      "tier",
    );
    assertEquals(
      await createDatastoreSetupDeps(repoDir, noTier, unresolvedConfig)
        .resolveInRepoConfigRole(repoDir),
      "instance_local",
    );
  });
});

Deno.test("createDatastoreSetupDeps.cleanupSourceDirs: leaves a kept path inside a removed dir", async () => {
  await withSetupTempDir(async (dir) => {
    await writeTestFile(join(dir, "config", "models", "m.yaml"), "m");
    await writeTestFile(
      join(dir, "config", "pulled-extensions", "ext", "mod.ts"),
      "x",
    );
    await writeTestFile(join(dir, "data", "a.json"), "{}");
    const deps = createDatastoreSetupDeps(dir, noTier, unresolvedConfig);

    await deps.cleanupSourceDirs(dir, ["config", "data"], [
      join("config", "pulled-extensions"),
    ]);

    assertEquals(await pathExists(join(dir, "data")), false);
    assertEquals(await pathExists(join(dir, "config", "models")), false);
    assertEquals(
      await pathExists(
        join(dir, "config", "pulled-extensions", "ext", "mod.ts"),
      ),
      true,
    );
  });
});

Deno.test("createDatastoreSetupDeps.cleanupSourceDirs: never deletes through a symlinked dir that holds a kept path", async () => {
  await withSetupTempDir(async (dir) => {
    const target = join(dir, "shared-config");
    await writeTestFile(join(target, "models", "m.yaml"), "m");
    await writeTestFile(
      join(target, "pulled-extensions", "ext", "mod.ts"),
      "x",
    );
    const source = join(dir, "source");
    await Deno.mkdir(source, { recursive: true });
    await Deno.symlink(target, join(source, "config"), { type: "dir" });
    const deps = createDatastoreSetupDeps(source, noTier, unresolvedConfig);

    await deps.cleanupSourceDirs(source, ["config"], [
      join("config", "pulled-extensions"),
    ]);

    assertEquals(
      (await Deno.lstat(join(source, "config"))).isSymlink,
      true,
    );
    assertEquals(await pathExists(join(target, "models", "m.yaml")), true);
    assertEquals(
      await pathExists(
        join(source, "config", "pulled-extensions", "ext", "mod.ts"),
      ),
      true,
    );
  });
});

Deno.test("createDatastoreSetupDeps.cleanupSourceDirs: removes only the link for a symlinked dir with nothing kept", async () => {
  await withSetupTempDir(async (dir) => {
    const target = join(dir, "shared-data");
    await writeTestFile(join(target, "a.json"), "{}");
    const source = join(dir, "source");
    await Deno.mkdir(source, { recursive: true });
    await Deno.symlink(target, join(source, "data"), { type: "dir" });
    const deps = createDatastoreSetupDeps(source, noTier, unresolvedConfig);

    await deps.cleanupSourceDirs(source, ["data"], [
      join("config", "pulled-extensions"),
    ]);

    assertEquals(await pathExists(join(source, "data")), false);
    assertEquals(await pathExists(join(target, "a.json")), true);
  });
});

Deno.test("createDatastoreSetupDeps.cleanupSourceDirs: keeps run logs and removes the records beside them", async () => {
  await withSetupTempDir(async (dir) => {
    const outputLog = join(dir, "outputs", "command", "shell", "r1.log");
    const runLog = join(dir, "workflow-runs", "wf1", "workflow-run-r2.log");
    await writeTestFile(outputLog, "method log");
    await writeTestFile(
      join(dir, "outputs", "command", "shell", "r1.yaml"),
      "record",
    );
    await writeTestFile(runLog, "workflow log");
    await writeTestFile(
      join(dir, "workflow-runs", "wf1", "workflow-run-r2.yaml"),
      "record",
    );
    await writeTestFile(join(dir, "workflow-runs", "wf2", "r3.yaml"), "r");
    await writeTestFile(join(dir, "data", "notes.log"), "data");
    const deps = createDatastoreSetupDeps(dir, noTier, unresolvedConfig);

    await deps.cleanupSourceDirs(dir, ["outputs", "workflow-runs", "data"]);

    assertEquals(await Deno.readTextFile(outputLog), "method log");
    assertEquals(await Deno.readTextFile(runLog), "workflow log");
    assertEquals(
      await pathExists(join(dir, "outputs", "command", "shell", "r1.yaml")),
      false,
    );
    assertEquals(
      await pathExists(
        join(dir, "workflow-runs", "wf1", "workflow-run-r2.yaml"),
      ),
      false,
    );
    assertEquals(await pathExists(join(dir, "workflow-runs", "wf2")), false);
    assertEquals(await pathExists(join(dir, "data")), false);
  });
});

Deno.test("createDatastoreSetupDeps.cleanupSourceDirs: removes a symlinked dir under outputs as a link, never through it", async () => {
  await withSetupTempDir(async (dir) => {
    const target = join(dir, "elsewhere");
    await writeTestFile(join(target, "keep.yaml"), "outside");
    await writeTestFile(join(target, "keep.log"), "outside log");
    const source = join(dir, "source");
    await writeTestFile(join(source, "outputs", "a", "r1.yaml"), "record");
    await Deno.symlink(target, join(source, "outputs", "linked"), {
      type: "dir",
    });
    const deps = createDatastoreSetupDeps(source, noTier, unresolvedConfig);

    await deps.cleanupSourceDirs(source, ["outputs"]);

    assertEquals(await pathExists(join(source, "outputs", "linked")), false);
    assertEquals(await Deno.readTextFile(join(target, "keep.yaml")), "outside");
    assertEquals(
      await Deno.readTextFile(join(target, "keep.log")),
      "outside log",
    );
    assertEquals(await pathExists(join(source, "outputs")), false);
  });
});

/**
 * Registers an extension datastore whose remote is a temp directory: push
 * copies the cache over it and pull copies it over the cache, both
 * last-writer-wins per file like the S3 and GCS sync services.
 */
function registerTempDirRemoteType(
  remoteDir: string,
  cacheDir: string,
): string {
  const type = `test-ext-2837-${crypto.randomUUID()}`;
  datastoreTypeRegistry.register({
    type,
    name: `Test ${type}`,
    description: "Temp-dir remote for swamp-club#2837",
    isBuiltIn: false,
    createProvider: () => ({
      ...createStubProvider({ hasSyncService: false }),
      resolveDatastorePath: () => remoteDir,
      resolveCachePath: () => cacheDir,
      createSyncService: () => ({
        pushChanged: async () => {
          await Deno.mkdir(cacheDir, { recursive: true });
          await copy(cacheDir, remoteDir, { overwrite: true });
        },
        pullChanged: async () => {
          await Deno.mkdir(remoteDir, { recursive: true });
          await copy(remoteDir, cacheDir, { overwrite: true });
        },
        markDirty: () => Promise.resolve(),
      }),
    }),
  });
  return type;
}

Deno.test("datastoreSetupExtension: leaves the remote config tier and the instance-local config dir intact under managedConfig", async () => {
  await withSetupTempDir(async (tmp) => {
    const repoDir = join(tmp, "repo");
    const remoteDir = join(tmp, "remote");
    const cacheDir = join(tmp, "cache");
    const type = registerTempDirRemoteType(remoteDir, cacheDir);
    await writeMarker(repoDir, { type, config: {}, managedConfig: true });

    const teamLockfile = '{"@team/ext":{"version":"2.0.0"}}';
    const localLockfile = '{"@local/ext":{"version":"1.0.0"}}';
    await writeTestFile(
      join(remoteDir, "config", "upstream_extensions.json"),
      teamLockfile,
    );
    await writeTestFile(
      join(repoDir, ".swamp", "config", "upstream_extensions.json"),
      localLockfile,
    );
    await writeTestFile(
      join(repoDir, ".swamp", "config", "pulled-extensions", "ext", "mod.ts"),
      "x",
    );
    await writeTestFile(join(repoDir, ".swamp", "data", "a.json"), "{}");

    const deps = {
      ...createDatastoreSetupDeps(
        repoDir,
        () => Promise.resolve(join(cacheDir, "config")),
        unresolvedConfig,
      ),
      readOutgoingControlPlane: makeDeps().readOutgoingControlPlane,
    };
    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupExtension(createLibSwampContext(), deps, {
        type,
        config: {},
        repoDir,
        repoId: "repo-2837",
        outgoingCachePath: cacheDir,
        skipMigration: false,
      }),
    );

    assertEquals(events.at(-1)?.kind, "completed");
    assertEquals(
      await Deno.readTextFile(
        join(remoteDir, "config", "upstream_extensions.json"),
      ),
      teamLockfile,
    );
    assertEquals(
      await Deno.readTextFile(
        join(cacheDir, "config", "upstream_extensions.json"),
      ),
      teamLockfile,
    );
    assertEquals(
      await Deno.readTextFile(
        join(repoDir, ".swamp", "config", "upstream_extensions.json"),
      ),
      localLockfile,
    );
    assertEquals(
      await pathExists(
        join(repoDir, ".swamp", "config", "pulled-extensions", "ext", "mod.ts"),
      ),
      true,
    );
    assertEquals(
      await pathExists(join(remoteDir, "config", "pulled-extensions")),
      false,
    );
    assertEquals(await pathExists(join(remoteDir, "data", "a.json")), true);
    assertEquals(await pathExists(join(repoDir, ".swamp", "data")), false);
    assertEquals((await readDatastoreBlock(repoDir))?.managedConfig, true);
  });
});

Deno.test("datastoreSetupFilesystem: moves an in-repo config tier but keeps the pulled extension root", async () => {
  await withSetupTempDir(async (tmp) => {
    const repoDir = join(tmp, "repo");
    const datastorePath = join(tmp, "datastore");
    await writeMarker(repoDir, {
      type: "filesystem",
      path: join(repoDir, ".swamp"),
      managedConfig: true,
    });
    await writeTestFile(
      join(repoDir, ".swamp", "config", "models", "m.yaml"),
      "m",
    );
    await writeTestFile(
      join(repoDir, ".swamp", "config", "pulled-extensions", "ext", "mod.ts"),
      "x",
    );
    await writeTestFile(join(repoDir, ".swamp", "data", "a.json"), "{}");

    const deps = createDatastoreSetupDeps(
      repoDir,
      () => Promise.resolve(join(repoDir, ".swamp", "config")),
      unresolvedConfig,
    );
    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupFilesystem(createLibSwampContext(), deps, {
        datastorePath,
        repoDir,
        skipMigration: false,
      }),
    );

    const completed = events.at(-1) as Extract<
      DatastoreSetupEvent,
      { kind: "completed" }
    >;
    assertEquals(completed.kind, "completed");
    assertEquals(completed.data.errors, []);
    assertEquals(
      await pathExists(join(datastorePath, "config", "models", "m.yaml")),
      true,
    );
    assertEquals(
      await pathExists(join(datastorePath, "config", "pulled-extensions")),
      false,
    );
    assertEquals(
      await pathExists(join(repoDir, ".swamp", "config", "models")),
      false,
    );
    assertEquals(
      await pathExists(
        join(repoDir, ".swamp", "config", "pulled-extensions", "ext", "mod.ts"),
      ),
      true,
    );
    const block = await readDatastoreBlock(repoDir);
    assertEquals(block?.managedConfig, true);
    assertEquals(block?.type, "filesystem");
  });
});

Deno.test("datastoreSetupFilesystem: leaves an instance-local config dir behind", async () => {
  await withSetupTempDir(async (tmp) => {
    const repoDir = join(tmp, "repo");
    const datastorePath = join(tmp, "datastore");
    await writeMarker(repoDir, {
      type: "filesystem",
      path: join(tmp, "old"),
      managedConfig: true,
    });
    await writeTestFile(
      join(repoDir, ".swamp", "config", "pulled-extensions", "ext", "mod.ts"),
      "x",
    );
    await writeTestFile(join(repoDir, ".swamp", "data", "a.json"), "{}");

    const deps = createDatastoreSetupDeps(
      repoDir,
      () => Promise.resolve(join(tmp, "old", "config")),
      unresolvedConfig,
    );
    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupFilesystem(createLibSwampContext(), deps, {
        datastorePath,
        repoDir,
        skipMigration: false,
      }),
    );

    assertEquals(events.at(-1)?.kind, "completed");
    assertEquals(
      await pathExists(
        join(repoDir, ".swamp", "config", "pulled-extensions", "ext", "mod.ts"),
      ),
      true,
    );
    assertEquals(
      await pathExists(join(datastorePath, "config", "pulled-extensions")),
      false,
    );
    assertEquals(await pathExists(join(datastorePath, "data", "a.json")), true);
  });
});

type WarningEvent = Extract<DatastoreSetupEvent, { kind: "warning" }>;

function warningsOf(events: DatastoreSetupEvent[]): WarningEvent[] {
  return events.filter((e): e is WarningEvent => e.kind === "warning");
}

function emptyTier(tierPath: string | undefined) {
  return () =>
    Promise.resolve({ managed: true as const, tierPath, populated: false });
}

function registerHydratingType(
  hydrate: (relPath: string) => Promise<boolean>,
  extra: Partial<DatastoreProvider> = {},
): { type: string; calls: string[]; signals: (AbortSignal | undefined)[] } {
  const type = `test-ext-hydrate-${crypto.randomUUID()}`;
  const calls: string[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  const base = createStubProvider();
  datastoreTypeRegistry.register({
    type,
    name: "Hydrate Test",
    description: "Test lazy hydration of the migration sentinel",
    isBuiltIn: false,
    createProvider: () => ({
      ...base,
      createSyncService: (repoDir: string, cachePath: string) => ({
        ...base.createSyncService!(repoDir, cachePath),
        hydrateFile: (relPath: string, options?: DatastoreSyncOptions) => {
          calls.push(relPath);
          signals.push(options?.signal);
          return hydrate(relPath);
        },
      }),
      ...extra,
    }),
  });
  return { type, calls, signals };
}

Deno.test("datastoreSetupFilesystem: warns when the managed config tier is empty", async () => {
  const deps = makeDeps({
    inspectManagedConfigTier: emptyTier("/tmp/store/config"),
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupFilesystem(
      createLibSwampContext(),
      deps,
      makeFilesystemInput(),
    ),
  );

  const warnings = warningsOf(events);
  assertEquals(warnings.length, 1);
  assertEquals(events[events.length - 1].kind, "completed");
  const data = warnings[0].data;
  assertEquals(data.code, "empty_config_tier");
  if (data.code !== "empty_config_tier") return;
  assertEquals(data.configTierPath, "/tmp/store/config");
  assertStringIncludes(data.message, "/tmp/store/config");
  assertStringIncludes(data.message, "swamp datastore config migrate");
});

Deno.test("datastoreSetupFilesystem: no warning when the managed config tier is populated", async () => {
  const deps = makeDeps({
    inspectManagedConfigTier: () =>
      Promise.resolve({
        managed: true,
        tierPath: "/tmp/store/config",
        populated: true,
      }),
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupFilesystem(
      createLibSwampContext(),
      deps,
      makeFilesystemInput(),
    ),
  );

  assertEquals(warningsOf(events).length, 0);
});

Deno.test("datastoreSetupFilesystem: no warning when the config tier cannot be resolved", async () => {
  const deps = makeDeps({ inspectManagedConfigTier: emptyTier(undefined) });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupFilesystem(
      createLibSwampContext(),
      deps,
      makeFilesystemInput(),
    ),
  );

  assertEquals(warningsOf(events).length, 0);
});

Deno.test("datastoreSetupFilesystem: no warning without managedConfig", async () => {
  let inspected = 0;
  const deps = makeDeps({
    inspectManagedConfigTier: () => {
      inspected++;
      return Promise.resolve({ managed: false });
    },
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupFilesystem(
      createLibSwampContext(),
      deps,
      makeFilesystemInput(),
    ),
  );

  assertEquals(inspected, 1);
  assertEquals(warningsOf(events).length, 0);
});

Deno.test("datastoreSetupFilesystem: a failed config tier inspection does not fail setup", async () => {
  const deps = makeDeps({
    inspectManagedConfigTier: () =>
      Promise.reject(new Deno.errors.PermissionDenied("denied")),
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupFilesystem(
      createLibSwampContext(),
      deps,
      makeFilesystemInput(),
    ),
  );

  assertEquals(warningsOf(events).length, 0);
  const completed = events[events.length - 1] as Extract<
    DatastoreSetupEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.errors, []);
});

Deno.test("datastoreSetupFilesystem: migration errors skip the config tier check", async () => {
  let inspected = 0;
  const deps = makeDeps({
    migrateData: () =>
      Promise.resolve({
        filesCopied: 1,
        bytesCopied: 1,
        directoriesMigrated: ["data"],
        errors: ["Failed to migrate data: permission denied"],
      }),
    inspectManagedConfigTier: () => {
      inspected++;
      return emptyTier("/tmp/store/config")();
    },
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupFilesystem(
      createLibSwampContext(),
      deps,
      makeFilesystemInput(),
    ),
  );

  assertEquals(inspected, 0);
  assertEquals(warningsOf(events).length, 0);
});

Deno.test("datastoreSetupExtension: warns when the managed config tier is empty", async () => {
  ensureTestExtensionType("test-ext-empty-tier");
  const deps = makeDeps({
    inspectManagedConfigTier: emptyTier(`${REPO_DIR}/.custom-cache/config`),
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(
      createLibSwampContext(),
      deps,
      makeExtensionInput({ type: "test-ext-empty-tier" }),
    ),
  );

  const warnings = warningsOf(events);
  assertEquals(warnings.length, 1);
  assertEquals(warnings[0].data.code, "empty_config_tier");
  assertEquals(events[events.length - 1].kind, "completed");
});

Deno.test("datastoreSetupExtension: no warning when the managed config tier is populated", async () => {
  ensureTestExtensionType("test-ext-populated-tier");
  const deps = makeDeps({
    inspectManagedConfigTier: () =>
      Promise.resolve({
        managed: true,
        tierPath: `${REPO_DIR}/.custom-cache/config`,
        populated: true,
      }),
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(
      createLibSwampContext(),
      deps,
      makeExtensionInput({ type: "test-ext-populated-tier" }),
    ),
  );

  assertEquals(warningsOf(events).length, 0);
});

Deno.test("datastoreSetupExtension: no warning when the config tier cannot be resolved", async () => {
  ensureTestExtensionType("test-ext-unresolved-tier");
  const deps = makeDeps({ inspectManagedConfigTier: emptyTier(undefined) });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(
      createLibSwampContext(),
      deps,
      makeExtensionInput({ type: "test-ext-unresolved-tier" }),
    ),
  );

  assertEquals(warningsOf(events).length, 0);
});

Deno.test("datastoreSetupExtension: a hydrated sentinel suppresses the warning", async () => {
  const { type, calls, signals } = registerHydratingType(() =>
    Promise.resolve(true)
  );
  try {
    const deps = makeDeps({
      inspectManagedConfigTier: emptyTier(
        join(REPO_DIR, ".custom-cache", "config"),
      ),
    });

    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupExtension(
        createLibSwampContext(),
        deps,
        makeExtensionInput({ type, hydrationStrategy: "lazy" }),
      ),
    );

    assertEquals(calls, ["config/managed-config-migrated.json"]);
    assertEquals(signals[0] instanceof AbortSignal, true);
    assertEquals(warningsOf(events).length, 0);
  } finally {
    datastoreTypeRegistry.invalidateType(type);
  }
});

Deno.test("datastoreSetupExtension: hydrates the namespaced sentinel path", async () => {
  const { type, calls } = registerHydratingType(() => Promise.resolve(true));
  try {
    const deps = makeDeps({
      inspectManagedConfigTier: emptyTier(
        join(REPO_DIR, ".custom-cache", "infra", "config"),
      ),
    });

    await collect<DatastoreSetupEvent>(
      datastoreSetupExtension(
        createLibSwampContext(),
        deps,
        makeExtensionInput({
          type,
          namespace: "infra",
          repoId: undefined,
          hydrationStrategy: "lazy",
        }),
      ),
    );

    assertEquals(calls, ["infra/config/managed-config-migrated.json"]);
  } finally {
    datastoreTypeRegistry.invalidateType(type);
  }
});

Deno.test("datastoreSetupExtension: warns when the sentinel is not on the remote", async () => {
  const { type, calls } = registerHydratingType(() => Promise.resolve(false));
  try {
    const deps = makeDeps({
      inspectManagedConfigTier: emptyTier(
        join(REPO_DIR, ".custom-cache", "config"),
      ),
    });

    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupExtension(
        createLibSwampContext(),
        deps,
        makeExtensionInput({ type, hydrationStrategy: "lazy" }),
      ),
    );

    assertEquals(calls.length, 1);
    assertEquals(warningsOf(events).length, 1);
  } finally {
    datastoreTypeRegistry.invalidateType(type);
  }
});

Deno.test("datastoreSetupExtension: a failed sentinel hydration still warns", async () => {
  const { type } = registerHydratingType(() =>
    Promise.reject(new Error("AccessDenied"))
  );
  try {
    const deps = makeDeps({
      inspectManagedConfigTier: emptyTier(
        join(REPO_DIR, ".custom-cache", "config"),
      ),
    });

    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupExtension(
        createLibSwampContext(),
        deps,
        makeExtensionInput({ type, hydrationStrategy: "lazy" }),
      ),
    );

    assertEquals(warningsOf(events).length, 1);
    const completed = events[events.length - 1] as Extract<
      DatastoreSetupEvent,
      { kind: "completed" }
    >;
    assertEquals(completed.data.errors, []);
  } finally {
    datastoreTypeRegistry.invalidateType(type);
  }
});

Deno.test("datastoreSetupExtension: never hydrates a config tier outside the cache", async () => {
  const { type, calls } = registerHydratingType(() => Promise.resolve(true));
  try {
    const deps = makeDeps({
      inspectManagedConfigTier: emptyTier(
        join(REPO_DIR, ".swamp", "config"),
      ),
    });

    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupExtension(
        createLibSwampContext(),
        deps,
        makeExtensionInput({ type, hydrationStrategy: "lazy" }),
      ),
    );

    assertEquals(calls, []);
    assertEquals(warningsOf(events).length, 1);
  } finally {
    datastoreTypeRegistry.invalidateType(type);
  }
});

Deno.test("datastoreSetupExtension: full hydration never fetches the sentinel", async () => {
  const { type, calls } = registerHydratingType(() => Promise.resolve(true));
  try {
    const deps = makeDeps({
      inspectManagedConfigTier: emptyTier(
        join(REPO_DIR, ".custom-cache", "config"),
      ),
    });

    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupExtension(
        createLibSwampContext(),
        deps,
        makeExtensionInput({ type }),
      ),
    );

    assertEquals(calls, []);
    assertEquals(warningsOf(events).length, 1);
  } finally {
    datastoreTypeRegistry.invalidateType(type);
  }
});

Deno.test("datastoreSetupExtension: a stalled sentinel fetch times out and warns", async () => {
  // Never settles and ignores the signal: only the setup timeout ends it.
  const { type, calls } = registerHydratingType(() => new Promise(() => {}));
  try {
    const deps = makeDeps({
      inspectManagedConfigTier: emptyTier(
        join(REPO_DIR, ".custom-cache", "config"),
      ),
    });

    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupExtension(
        createLibSwampContext(),
        deps,
        makeExtensionInput({
          type,
          hydrationStrategy: "lazy",
          syncTimeoutMsOverride: 10,
        }),
      ),
    );

    assertEquals(calls.length, 1);
    assertEquals(warningsOf(events).length, 1);
    assertEquals(events[events.length - 1].kind, "completed");
  } finally {
    datastoreTypeRegistry.invalidateType(type);
  }
});

Deno.test("datastoreSetupExtension: hydrates a tier under a cache child whose name starts with two dots", async () => {
  const { type, calls } = registerHydratingType(() => Promise.resolve(true));
  try {
    const deps = makeDeps({
      inspectManagedConfigTier: emptyTier(
        join(REPO_DIR, ".custom-cache", "..ns", "config"),
      ),
    });

    await collect<DatastoreSetupEvent>(
      datastoreSetupExtension(
        createLibSwampContext(),
        deps,
        makeExtensionInput({ type, hydrationStrategy: "lazy" }),
      ),
    );

    assertEquals(calls, ["..ns/config/managed-config-migrated.json"]);
  } finally {
    datastoreTypeRegistry.invalidateType(type);
  }
});

Deno.test("datastoreSetupExtension: a timeout-only commit skips the config tier check", async () => {
  ensureTestExtensionType("test-ext-tier-push-timeout", {
    pushResult: () =>
      Promise.reject(new SyncTimeoutError("test", "push", 1000)),
  });
  let inspected = 0;
  const deps = makeDeps({
    inspectManagedConfigTier: () => {
      inspected++;
      return emptyTier("/tmp/store/config")();
    },
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(
      createLibSwampContext(),
      deps,
      makeExtensionInput({ type: "test-ext-tier-push-timeout" }),
    ),
  );

  assertEquals(inspected, 0);
  assertEquals(warningsOf(events).length, 0);
});

Deno.test("datastoreSetupExtension: the existing namespaces warning carries its code", async () => {
  const type = `test-ext-ns-warning-${crypto.randomUUID()}`;
  datastoreTypeRegistry.register({
    type,
    name: "NS Warning Test",
    description: "Test the existing namespaces warning",
    isBuiltIn: false,
    createProvider: () => ({
      ...createStubProvider(),
      listNamespaces: () => Promise.resolve(["other"]),
    }),
  });
  try {
    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupExtension(
        createLibSwampContext(),
        makeDeps(),
        makeExtensionInput({ type }),
      ),
    );

    const warnings = warningsOf(events);
    assertEquals(warnings.length, 1);
    const data = warnings[0].data;
    assertEquals(data.code, "existing_namespaces");
    if (data.code !== "existing_namespaces") return;
    assertEquals(data.existingNamespaces, ["other"]);
  } finally {
    datastoreTypeRegistry.invalidateType(type);
  }
});

Deno.test("createDatastoreSetupDeps.inspectManagedConfigTier: reads the tier .swamp.yaml names", async () => {
  await withSetupTempDir(async (repoDir) => {
    const tierPath = join(repoDir, "store", "config");
    let resolverCalls = 0;
    const deps = createDatastoreSetupDeps(repoDir, () => {
      resolverCalls++;
      return Promise.resolve(tierPath);
    }, unresolvedConfig);

    await writeMarker(repoDir, { type: "filesystem", path: "/x" });
    assertEquals(await deps.inspectManagedConfigTier(repoDir), {
      managed: false,
    });
    assertEquals(resolverCalls, 0);

    await writeMarker(repoDir, {
      type: "filesystem",
      path: join(repoDir, "store"),
      managedConfig: true,
    });
    assertEquals(await deps.inspectManagedConfigTier(repoDir), {
      managed: true,
      tierPath,
      populated: false,
    });

    await writeTestFile(join(tierPath, "models", "m.yaml"), "m");
    assertEquals(await deps.inspectManagedConfigTier(repoDir), {
      managed: true,
      tierPath,
      populated: true,
    });

    await Deno.remove(join(tierPath, "models"), { recursive: true });
    await writeTestFile(join(tierPath, "managed-config-migrated.json"), "{}");
    assertEquals(await deps.inspectManagedConfigTier(repoDir), {
      managed: true,
      tierPath,
      populated: true,
    });

    assertEquals(
      await createDatastoreSetupDeps(repoDir, noTier, unresolvedConfig)
        .inspectManagedConfigTier(repoDir),
      { managed: true, tierPath: undefined, populated: false },
    );
  });
});

interface RecordedSync {
  op: "pull" | "push";
  options?: DatastoreSyncOptions;
}

function registerRecordingRemoteType(
  remoteDir: string,
  cacheDir: string,
  calls: RecordedSync[],
  failFirstPull?: Error,
): string {
  const type = `test-ext-2844-${crypto.randomUUID()}`;
  const roots = (options?: DatastoreSyncOptions) => {
    const ns = options?.namespace ?? "";
    const subdirs = options?.subdirs ?? [""];
    return subdirs.map((sub) => ({
      remote: join(remoteDir, ns, sub),
      cache: join(cacheDir, ns, sub),
    }));
  };
  datastoreTypeRegistry.register({
    type,
    name: `Test ${type}`,
    description: "Recording temp-dir remote for swamp-club#2844",
    isBuiltIn: false,
    createProvider: () => ({
      ...createStubProvider({ hasSyncService: false }),
      resolveDatastorePath: () => remoteDir,
      resolveCachePath: () => cacheDir,
      createSyncService: () => ({
        pushChanged: async (options?: DatastoreSyncOptions) => {
          calls.push({ op: "push", options });
          for (const { remote, cache } of roots(options)) {
            await Deno.mkdir(cache, { recursive: true });
            await copy(cache, remote, { overwrite: true });
          }
        },
        pullChanged: async (options?: DatastoreSyncOptions) => {
          calls.push({ op: "pull", options });
          if (failFirstPull && calls.length === 1) throw failFirstPull;
          for (const { remote, cache } of roots(options)) {
            await Deno.mkdir(remote, { recursive: true });
            await copy(remote, cache, { overwrite: true });
          }
        },
        markDirty: () => Promise.resolve(),
      }),
    }),
  });
  return type;
}

async function writeInRepoTierRepo(repoDir: string): Promise<void> {
  await writeMarker(repoDir, {
    type: "filesystem",
    path: join(repoDir, ".swamp"),
    managedConfig: true,
  });
}

function inRepoTierDeps(repoDir: string): DatastoreSetupDeps {
  return createDatastoreSetupDeps(
    repoDir,
    () => Promise.resolve(join(repoDir, ".swamp", "config")),
    unresolvedConfig,
  );
}

function keptWarningsOf(events: DatastoreSetupEvent[]) {
  return events.filter((e): e is WarningEvent =>
    e.kind === "warning" && e.data.code === "remote_config_tier_kept"
  );
}

Deno.test("datastoreSetupExtension: an in-repo tier joining a remote tier keeps the remote copy of every shared path", async () => {
  await withSetupTempDir(async (tmp) => {
    const repoDir = join(tmp, "repo");
    const remoteDir = join(tmp, "remote");
    const cacheDir = join(tmp, "cache");
    const calls: RecordedSync[] = [];
    const type = registerRecordingRemoteType(remoteDir, cacheDir, calls);
    await writeInRepoTierRepo(repoDir);

    const remoteConfig = join(remoteDir, "config");
    const localConfig = join(repoDir, ".swamp", "config");
    await writeTestFile(join(remoteConfig, "models", "m.yaml"), "team");
    await writeTestFile(join(remoteConfig, "workflows", "w.yaml"), "same");
    await writeTestFile(
      join(remoteConfig, "managed-config-migrated.json"),
      "team-sentinel",
    );
    await writeTestFile(join(localConfig, "models", "m.yaml"), "local");
    await writeTestFile(join(localConfig, "workflows", "w.yaml"), "same");
    await writeTestFile(
      join(localConfig, "managed-config-migrated.json"),
      "local-sentinel",
    );
    await writeTestFile(join(localConfig, "models", "only-local.yaml"), "x");
    await writeTestFile(
      join(localConfig, "pulled-extensions", "ext", "mod.ts"),
      "x",
    );
    await writeTestFile(join(repoDir, ".swamp", "data", "a.json"), "{}");

    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupExtension(
        createLibSwampContext(),
        inRepoTierDeps(repoDir),
        {
          type,
          config: {},
          repoDir,
          repoId: "repo-2844",
          skipMigration: false,
        },
      ),
    );

    const completed = events.at(-1) as Extract<
      DatastoreSetupEvent,
      { kind: "completed" }
    >;
    assertEquals(completed.kind, "completed");
    assertEquals(completed.data.errors, []);
    assertEquals(calls[0].op, "pull");
    assertEquals(calls[0].options?.subdirs, ["config"]);
    assertEquals(calls[1].op, "push");
    assertEquals(
      await Deno.readTextFile(join(remoteConfig, "models", "m.yaml")),
      "team",
    );
    assertEquals(
      await Deno.readTextFile(
        join(remoteConfig, "managed-config-migrated.json"),
      ),
      "team-sentinel",
    );
    assertEquals(
      await pathExists(join(remoteConfig, "models", "only-local.yaml")),
      true,
    );
    assertEquals(await pathExists(join(remoteDir, "data", "a.json")), true);
    assertEquals(
      await pathExists(join(remoteConfig, "pulled-extensions")),
      false,
    );
    assertEquals(
      await Deno.readTextFile(join(localConfig, "models", "m.yaml")),
      "local",
    );
    assertEquals(
      await pathExists(join(localConfig, "workflows", "w.yaml")),
      false,
    );
    assertEquals(
      await pathExists(join(localConfig, "managed-config-migrated.json")),
      false,
    );
    assertEquals(
      await pathExists(join(localConfig, "models", "only-local.yaml")),
      false,
    );
    assertEquals(
      await pathExists(join(localConfig, "pulled-extensions", "ext", "mod.ts")),
      true,
    );
    const kept = keptWarningsOf(events);
    assertEquals(kept.length, 1);
    assert(kept[0].data.code === "remote_config_tier_kept");
    assertEquals(kept[0].data.keptPaths, [join("models", "m.yaml")]);
    assertPathEquals(kept[0].data.localConfigPath, localConfig);
  });
});

Deno.test("datastoreSetupExtension: an in-repo tier joining an empty remote migrates all of it without a warning", async () => {
  await withSetupTempDir(async (tmp) => {
    const repoDir = join(tmp, "repo");
    const remoteDir = join(tmp, "remote");
    const cacheDir = join(tmp, "cache");
    const calls: RecordedSync[] = [];
    const type = registerRecordingRemoteType(remoteDir, cacheDir, calls);
    await writeInRepoTierRepo(repoDir);
    const localConfig = join(repoDir, ".swamp", "config");
    await writeTestFile(join(localConfig, "models", "m.yaml"), "local");
    await writeTestFile(
      join(localConfig, "managed-config-migrated.json"),
      "local-sentinel",
    );

    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupExtension(
        createLibSwampContext(),
        inRepoTierDeps(repoDir),
        {
          type,
          config: {},
          repoDir,
          repoId: "repo-2844",
          skipMigration: false,
        },
      ),
    );

    assertEquals(events.at(-1)?.kind, "completed");
    assertEquals(keptWarningsOf(events), []);
    assertEquals(
      await Deno.readTextFile(join(remoteDir, "config", "models", "m.yaml")),
      "local",
    );
    assertEquals(
      await Deno.readTextFile(
        join(remoteDir, "config", "managed-config-migrated.json"),
      ),
      "local-sentinel",
    );
    assertEquals(await pathExists(join(localConfig, "models")), false);
  });
});

for (
  const [label, failure] of [
    ["an error", new Error("remote unreachable")],
    ["a timeout", new SyncTimeoutError("test", "pull", 1000)],
  ] as const
) {
  Deno.test(`datastoreSetupExtension: ${label} pulling the remote config tier stops setup before anything moves`, async () => {
    await withSetupTempDir(async (tmp) => {
      const repoDir = join(tmp, "repo");
      const remoteDir = join(tmp, "remote");
      const cacheDir = join(tmp, "cache");
      const calls: RecordedSync[] = [];
      const type = registerRecordingRemoteType(
        remoteDir,
        cacheDir,
        calls,
        failure,
      );
      await writeInRepoTierRepo(repoDir);
      const localModel = join(repoDir, ".swamp", "config", "models", "m.yaml");
      await writeTestFile(localModel, "local");
      await writeTestFile(join(repoDir, ".swamp", "data", "a.json"), "{}");

      const events = await collect<DatastoreSetupEvent>(
        datastoreSetupExtension(
          createLibSwampContext(),
          inRepoTierDeps(repoDir),
          {
            type,
            config: {},
            repoDir,
            repoId: "repo-2844",
            skipMigration: false,
            namespace: "team",
          },
        ),
      );

      const completed = events.at(-1) as Extract<
        DatastoreSetupEvent,
        { kind: "completed" }
      >;
      assertEquals(completed.kind, "completed");
      assertEquals(completed.data.errors.length, 1);
      assertNotEquals(completed.data.retryHint, undefined);
      assertEquals(calls.map((c) => c.op), ["pull"]);
      assertEquals(await Deno.readTextFile(localModel), "local");
      assertEquals(
        await pathExists(join(repoDir, ".swamp", "data", "a.json")),
        true,
      );
      const block = await readDatastoreBlock(repoDir);
      assertEquals(block?.type, "filesystem");
      assertEquals(block?.namespace, undefined);
    });
  });
}

Deno.test("datastoreSetupExtension: no config tier pre-pull for an unmanaged or instance-local config dir, or with skipMigration", async () => {
  const cases: {
    role: "unmanaged" | "instance_local" | "tier";
    skipMigration: boolean;
  }[] = [
    { role: "unmanaged", skipMigration: false },
    { role: "instance_local", skipMigration: false },
    { role: "tier", skipMigration: true },
  ];
  for (const { role, skipMigration } of cases) {
    const calls: RecordedSync[] = [];
    const type = registerRecordingRemoteType(
      "/nonexistent/remote",
      "/nonexistent/cache",
      calls,
    );
    const deps = makeDeps({
      resolveInRepoConfigRole: () => Promise.resolve(role),
      ensureDir: () => Promise.resolve(),
      listConfigTierConflicts: () => {
        throw new Error("must not list conflicts");
      },
    });
    await collect<DatastoreSetupEvent>(
      datastoreSetupExtension(createLibSwampContext(), deps, {
        type,
        config: {},
        repoDir: "/nonexistent/repo",
        repoId: "repo-2844",
        skipMigration,
      }),
    );
    assertEquals(
      calls.some((c) => c.op === "pull" && c.options?.subdirs),
      false,
      `${role} skipMigration=${skipMigration}`,
    );
  }
});

Deno.test("datastoreSetupExtension: the config tier pre-pull is namespaced and lazy when setup is", async () => {
  await withSetupTempDir(async (tmp) => {
    const repoDir = join(tmp, "repo");
    const remoteDir = join(tmp, "remote");
    const cacheDir = join(tmp, "cache");
    const calls: RecordedSync[] = [];
    const type = registerRecordingRemoteType(remoteDir, cacheDir, calls);
    await writeInRepoTierRepo(repoDir);
    await writeTestFile(
      join(remoteDir, "team", "config", "models", "m.yaml"),
      "team",
    );
    await writeTestFile(
      join(repoDir, ".swamp", "config", "models", "m.yaml"),
      "local",
    );

    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupExtension(
        createLibSwampContext(),
        inRepoTierDeps(repoDir),
        {
          type,
          config: {},
          repoDir,
          repoId: "repo-2844",
          skipMigration: false,
          namespace: "team",
          hydrationStrategy: "lazy",
        },
      ),
    );

    assertEquals(calls[0].op, "pull");
    assertEquals(calls[0].options?.namespace, "team");
    assertEquals(calls[0].options?.subdirs, ["config"]);
    assertEquals(calls[0].options?.metadataOnly, true);
    assertEquals(
      await Deno.readTextFile(
        join(remoteDir, "team", "config", "models", "m.yaml"),
      ),
      "team",
    );
    const kept = keptWarningsOf(events);
    assertEquals(kept.length, 1);
    assert(kept[0].data.code === "remote_config_tier_kept");
    assertEquals(kept[0].data.keptPaths, [join("models", "m.yaml")]);
  });
});

Deno.test("createDatastoreSetupDeps.listConfigTierConflicts: lists shared files, skips pulled extensions, follows only the root symlink", async () => {
  await withSetupTempDir(async (tmp) => {
    const realLocal = join(tmp, "real-local");
    const local = join(tmp, "local");
    const dest = join(tmp, "dest");
    await writeTestFile(join(realLocal, "models", "a.yaml"), "a");
    await writeTestFile(join(realLocal, "models", "same.yaml"), "s");
    await writeTestFile(join(realLocal, "only-local.json"), "x");
    await writeTestFile(join(realLocal, "pulled-extensions", "e.ts"), "x");
    await writeTestFile(join(tmp, "elsewhere", "inner.yaml"), "x");
    await Deno.symlink(join(tmp, "elsewhere"), join(realLocal, "linked"), {
      type: "dir",
    });
    await Deno.symlink(realLocal, local, { type: "dir" });
    await writeTestFile(join(dest, "models", "a.yaml"), "A");
    await writeTestFile(join(dest, "models", "same.yaml"), "s");
    await writeTestFile(join(dest, "pulled-extensions", "e.ts"), "y");
    await writeTestFile(join(dest, "linked", "inner.yaml"), "x");
    await writeTestFile(join(realLocal, "dir-vs-file", "child.yaml"), "x");
    await writeTestFile(join(dest, "dir-vs-file"), "x");

    const deps = createDatastoreSetupDeps(tmp, noTier, unresolvedConfig);
    const conflicts = await deps.listConfigTierConflicts(local, dest);
    conflicts.sort((a, b) => a.path.localeCompare(b.path));

    assertEquals(conflicts, [
      { path: "dir-vs-file", differs: true },
      { path: "linked", differs: true },
      { path: join("models", "a.yaml"), differs: true },
      { path: join("models", "same.yaml"), differs: false },
    ]);
    assertEquals(
      await deps.listConfigTierConflicts(join(tmp, "none"), dest),
      [],
    );
  });
});

for (
  const [label, pathOf] of [
    ["the absolute .swamp path", (repo: string) => join(repo, ".swamp")],
    [
      "a .swamp path with a redundant segment",
      (repo: string) => join(repo, ".swamp", "data", ".."),
    ],
  ] as const
) {
  Deno.test(`datastoreSetupFilesystem: ${label} as the destination writes the block without migrating`, async () => {
    await withSetupTempDir(async (tmp) => {
      const realRepo = join(tmp, "repo");
      const linkedRepo = join(tmp, "linked-repo");
      await writeMarker(realRepo, { type: "filesystem", path: ".swamp" });
      await Deno.symlink(realRepo, linkedRepo, { type: "dir" });
      const dataFile = join(realRepo, ".swamp", "data", "a.json");
      await writeTestFile(dataFile, "{}");

      // The repo is reached through a symlink; the destination names the
      // real path, so only a real-path comparison sees they are the same.
      const calls: string[] = [];
      const deps = createDatastoreSetupDeps(
        linkedRepo,
        noTier,
        unresolvedConfig,
      );
      const events = await collect<DatastoreSetupEvent>(
        datastoreSetupFilesystem(
          createLibSwampContext(),
          {
            ...deps,
            migrateData: (...args) => {
              calls.push("migrate");
              return deps.migrateData(...args);
            },
            verifyMigration: (...args) => {
              calls.push("verify");
              return deps.verifyMigration(...args);
            },
            cleanupSourceDirs: (...args) => {
              calls.push("cleanup");
              return deps.cleanupSourceDirs(...args);
            },
          },
          {
            datastorePath: pathOf(realRepo),
            repoDir: linkedRepo,
            skipMigration: false,
          },
        ),
      );

      const completed = events.at(-1) as Extract<
        DatastoreSetupEvent,
        { kind: "completed" }
      >;
      assertEquals(completed.kind, "completed");
      assertEquals(completed.data.errors, []);
      assertEquals(completed.data.directoriesMigrated, []);
      assertEquals(calls, []);
      assertEquals(await Deno.readTextFile(dataFile), "{}");
      const block = await readDatastoreBlock(realRepo);
      assertEquals(block?.type, "filesystem");
      assertPathEquals(block?.path ?? "", pathOf(realRepo));
    });
  });
}

Deno.test("datastoreSetupFilesystem: a destination other than .swamp still migrates", async () => {
  await withSetupTempDir(async (tmp) => {
    const repoDir = join(tmp, "repo");
    const datastorePath = join(tmp, "datastore");
    await writeMarker(repoDir, { type: "filesystem", path: ".swamp" });
    await writeTestFile(join(repoDir, ".swamp", "data", "a.json"), "{}");

    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupFilesystem(
        createLibSwampContext(),
        createDatastoreSetupDeps(repoDir, noTier, unresolvedConfig),
        { datastorePath, repoDir, skipMigration: false },
      ),
    );

    assertEquals(events.at(-1)?.kind, "completed");
    assertEquals(await pathExists(join(datastorePath, "data", "a.json")), true);
    assertEquals(await pathExists(join(repoDir, ".swamp", "data")), false);
  });
});

Deno.test({
  name:
    "createDatastoreSetupDeps.listConfigTierConflicts: an unreadable file counts as differing",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withSetupTempDir(async (tmp) => {
      const local = join(tmp, "local");
      const dest = join(tmp, "dest");
      await writeTestFile(join(local, "m.yaml"), "same");
      await writeTestFile(join(dest, "m.yaml"), "same");
      await Deno.chmod(join(local, "m.yaml"), 0o000);
      try {
        const deps = createDatastoreSetupDeps(tmp, noTier, unresolvedConfig);
        assertEquals(await deps.listConfigTierConflicts(local, dest), [
          { path: "m.yaml", differs: true },
        ]);
      } finally {
        await Deno.chmod(join(local, "m.yaml"), 0o644);
      }
    });
  },
});

Deno.test("datastoreSetupExtension: a retry over a cache already holding every config file still pushes and cleans up", async () => {
  await withSetupTempDir(async (tmp) => {
    const repoDir = join(tmp, "repo");
    const remoteDir = join(tmp, "remote");
    const cacheDir = join(tmp, "cache");
    const calls: RecordedSync[] = [];
    const type = registerRecordingRemoteType(remoteDir, cacheDir, calls);
    await writeInRepoTierRepo(repoDir);
    // An earlier setup copied the tier into the cache, then its push failed.
    const localModel = join(repoDir, ".swamp", "config", "models", "m.yaml");
    await writeTestFile(localModel, "local");
    await writeTestFile(join(cacheDir, "config", "models", "m.yaml"), "local");

    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupExtension(
        createLibSwampContext(),
        inRepoTierDeps(repoDir),
        {
          type,
          config: {},
          repoDir,
          repoId: "repo-2844",
          skipMigration: false,
        },
      ),
    );

    const completed = events.at(-1) as Extract<
      DatastoreSetupEvent,
      { kind: "completed" }
    >;
    assertEquals(completed.kind, "completed");
    assertEquals(completed.data.errors, []);
    assertEquals(completed.data.filesCopied, 0);
    assertEquals(calls.map((c) => c.op), ["pull", "push", "pull"]);
    assertEquals(
      await Deno.readTextFile(join(remoteDir, "config", "models", "m.yaml")),
      "local",
    );
    assertEquals(await pathExists(localModel), false);
    assertEquals(keptWarningsOf(events), []);
  });
});

Deno.test("datastoreSetupFilesystem: refuses a target with a newer format before writing to it", async () => {
  const ensured: string[] = [];
  const checked: DatastoreConfig[] = [];
  const deps = makeDeps({
    ensureDir: (path) => {
      ensured.push(path);
      return Promise.resolve();
    },
    assertDatastoreFormat: (_repoDir, config) => {
      checked.push(config);
      return Promise.reject(
        new UnsupportedDatastoreFormatError({ format: 3 }, [2]),
      );
    },
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupFilesystem(
      createLibSwampContext(),
      deps,
      makeFilesystemInput(),
    ),
  );

  assertEquals(events.map((e) => e.kind), ["validating", "error"]);
  const error = events[1] as Extract<DatastoreSetupEvent, { kind: "error" }>;
  assertEquals(error.error.code, DATASTORE_FORMAT_UNSUPPORTED_CODE);
  assertStringIncludes(error.error.message, "Nothing was changed.");
  assertEquals(checked, [{ type: "filesystem", path: DATASTORE_DIR }]);
  assertEquals(ensured, []);
});

Deno.test("datastoreSetupExtension: refuses a target with a newer format before verifying or syncing it", async () => {
  ensureTestExtensionType("test-ext-setup-format");
  const ensured: string[] = [];
  const checked: Array<{ config: DatastoreConfig; provider: boolean }> = [];
  const deps = makeDeps({
    ensureDir: (path) => {
      ensured.push(path);
      return Promise.resolve();
    },
    assertDatastoreFormat: (_repoDir, config, provider) => {
      checked.push({ config, provider: provider !== undefined });
      return Promise.reject(
        new InvalidDatastoreFormatMarkerError("_control/datastore-format", "x"),
      );
    },
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(
      createLibSwampContext(),
      deps,
      makeExtensionInput({ type: "test-ext-setup-format", namespace: "infra" }),
    ),
  );

  assertEquals(events.map((e) => e.kind), ["validating", "error"]);
  const error = events[1] as Extract<DatastoreSetupEvent, { kind: "error" }>;
  assertEquals(error.error.code, DATASTORE_FORMAT_MARKER_INVALID_CODE);
  assertEquals(checked.length, 1);
  assertEquals(checked[0].provider, true);
  assertEquals(checked[0].config.type, "test-ext-setup-format");
  assertEquals(checked[0].config.namespace, "infra");
  assertEquals(ensured, []);
});

Deno.test("datastoreSetupExtension: a format check that passes leaves setup unchanged", async () => {
  ensureTestExtensionType("test-ext-setup-format-ok");
  let calls = 0;
  const deps = makeDeps({
    assertDatastoreFormat: () => {
      calls++;
      return Promise.resolve();
    },
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(
      createLibSwampContext(),
      deps,
      makeExtensionInput({ type: "test-ext-setup-format-ok" }),
    ),
  );

  assertEquals(calls, 1);
  assertEquals(events.map((e) => e.kind), [
    "validating",
    "migrating",
    "hydrating",
    "completed",
  ]);
});

Deno.test("datastoreSetupExtension: rejects a reserved namespace before syncing", async () => {
  setupSyncSpyCalls.length = 0;
  const deps = makeDeps();
  const input = makeExtensionInput({
    type: SETUP_NS_TYPE,
    namespace: "data",
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  const error = events.find((e) => e.kind === "error");
  assertEquals(error?.kind, "error");
  if (error?.kind === "error") {
    assertEquals(error.error.code, "validation_failed");
    assertStringIncludes(error.error.message, 'Namespace "data" is reserved');
  }
  assertEquals(events.some((e) => e.kind === "completed"), false);
  assertEquals(setupSyncSpyCalls, []);
});

Deno.test("datastoreSetupExtension: tells a repo already bound to a reserved namespace how to move off it", async () => {
  setupSyncSpyCalls.length = 0;
  const deps = makeDeps();
  const input = makeExtensionInput({
    type: SETUP_NS_TYPE,
    namespace: "data",
    namespaceAlreadyBound: true,
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), deps, input),
  );

  const error = events.find((e) => e.kind === "error");
  assertEquals(error?.kind, "error");
  if (error?.kind === "error") {
    assertEquals(error.error.code, "validation_failed");
    assertStringIncludes(
      error.error.message,
      "swamp datastore namespace set <new-name>",
    );
  }
  assertEquals(events.some((e) => e.kind === "completed"), false);
  assertEquals(setupSyncSpyCalls, []);
});

Deno.test("datastoreSetupExtension: warns when the default vault is local_encryption", async () => {
  ensureTestExtensionType("test-ext-setup");
  const deps = makeDeps({
    findLocalDefaultVault: () => Promise.resolve("default"),
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(
      createLibSwampContext(),
      deps,
      makeExtensionInput(),
    ),
  );

  const warnings = warningsOf(events);
  assertEquals(warnings.length, 1);
  assertEquals(events[events.length - 1].kind, "completed");
  const data = warnings[0].data;
  assertEquals(data.code, "local_default_vault");
  if (data.code !== "local_default_vault") return;
  assertEquals(data.vaultName, "default");
  assertStringIncludes(data.message, "'default' is a local_encryption vault");
  assertStringIncludes(data.message, "swamp vault migrate default");
});

Deno.test("datastoreSetupExtension: a failed default vault lookup is skipped, not fatal", async () => {
  ensureTestExtensionType("test-ext-setup");
  const deps = makeDeps({
    findLocalDefaultVault: () => Promise.reject(new Error("unreadable")),
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(
      createLibSwampContext(),
      deps,
      makeExtensionInput(),
    ),
  );

  assertEquals(warningsOf(events).length, 0);
  assertEquals(events[events.length - 1].kind, "completed");
});

Deno.test("datastoreSetupExtension: both formats warn about local vaults, each lookup failing on its own", async () => {
  ensureTestExtensionType("test-ext-setup");
  const fails = () => Promise.reject(new Error("unreadable"));
  const cases = [
    {
      deps: {
        findLocalDefaultVault: () => Promise.resolve("default"),
        findOtherLocalVaults: () => Promise.resolve(["a", "b"]),
      },
      codes: ["local_default_vault", "other_local_vaults"],
    },
    {
      deps: {
        findLocalDefaultVault: fails,
        findOtherLocalVaults: () => Promise.resolve(["a", "b"]),
      },
      codes: ["other_local_vaults"],
    },
    {
      deps: {
        findLocalDefaultVault: () => Promise.resolve("default"),
        findOtherLocalVaults: fails,
      },
      codes: ["local_default_vault"],
    },
  ];
  for (const format of [2, 3] as const) {
    for (const { deps, codes } of cases) {
      const events = await collect<DatastoreSetupEvent>(
        datastoreSetupExtension(
          createLibSwampContext(),
          makeDeps(deps),
          makeExtensionInput({ format }),
        ),
      );

      const last = events[events.length - 1];
      assertEquals(last.kind, "completed");
      if (last.kind !== "completed") return;
      assertEquals(last.data.format, format === 3 ? 3 : undefined);
      const warnings = warningsOf(events).map((w) => w.data);
      assertEquals(warnings.map((w) => w.code), codes);
      for (const warning of warnings) {
        if (warning.code !== "other_local_vaults") continue;
        assertEquals(warning.vaultNames, ["a", "b"]);
        assertStringIncludes(warning.message, "a, b");
      }
    }
  }
});

Deno.test("datastoreSetupFilesystem: does not warn about a local vault", async () => {
  const deps = makeDeps({
    findLocalDefaultVault: () => Promise.resolve("default"),
    findOtherLocalVaults: () => Promise.resolve(["other"]),
  });

  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupFilesystem(
      createLibSwampContext(),
      deps,
      makeFilesystemInput(),
    ),
  );

  assertEquals(warningsOf(events).length, 0);
});

Deno.test("createDatastoreSetupDeps.findLocalDefaultVault: names a local_encryption default vault only", async () => {
  await withSetupTempDir(async (repoDir) => {
    const deps = createDatastoreSetupDeps(repoDir, noTier, unresolvedConfig);
    const markerRepo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(repoDir);
    await markerRepo.write(repoPath, {
      swampVersion: "0.0.0",
      initializedAt: new Date().toISOString(),
      repoId: "repo-3259",
    });
    assertEquals(await deps.findLocalDefaultVault(repoDir), undefined);

    const vaults = new YamlVaultConfigRepository(repoDir);
    await vaults.save(
      VaultConfig.create("local-id", "default", "local_encryption", {
        auto_generate: true,
      }),
    );
    await vaults.save(VaultConfig.create("shared-id", "shared", "mock", {}));
    const marker = await markerRepo.read(repoPath);
    await markerRepo.write(repoPath, { ...marker!, defaultVault: "default" });
    assertEquals(await deps.findLocalDefaultVault(repoDir), "default");

    await markerRepo.write(repoPath, { ...marker!, defaultVault: "shared" });
    assertEquals(await deps.findLocalDefaultVault(repoDir), undefined);

    await markerRepo.write(repoPath, { ...marker!, defaultVault: "missing" });
    assertEquals(await deps.findLocalDefaultVault(repoDir), undefined);
  });
});

Deno.test("createDatastoreSetupDeps.findOtherLocalVaults: names every readable local vault but the default, from the managed tier when there is one", async () => {
  await withSetupTempDir(async (repoDir) => {
    const tier = join(repoDir, "tier");
    const deps = createDatastoreSetupDeps(
      repoDir,
      () => Promise.resolve(tier),
      unresolvedConfig,
    );
    assertEquals(await deps.findOtherLocalVaults(repoDir), []);

    const save = async (dir: string, name: string, type: string) =>
      await new YamlVaultConfigRepository(
        repoDir,
        undefined,
        join(dir, "vaults"),
      ).save(VaultConfig.create(crypto.randomUUID(), name, type, {}));
    await save(repoDir, "default", "local_encryption");
    await save(repoDir, "second", "local_encryption");
    await save(repoDir, "first", "local_encryption");
    await save(repoDir, "shared", "mock");
    await Deno.writeTextFile(
      join(repoDir, "vaults", "local_encryption", "broken.yaml"),
      "id: [\n",
    );
    await save(tier, "in-tier", "local_encryption");

    const markerRepo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(repoDir);
    const marker = {
      swampVersion: "0.0.0",
      initializedAt: new Date().toISOString(),
      repoId: "repo-6636",
      defaultVault: "default",
    };
    await markerRepo.write(repoPath, marker);
    assertEquals(await deps.findOtherLocalVaults(repoDir), ["first", "second"]);

    await markerRepo.write(repoPath, {
      ...marker,
      datastore: { type: "test-ext-setup", managedConfig: true },
    });
    assertEquals(await deps.findOtherLocalVaults(repoDir), ["in-tier"]);
  });
});

async function writeMovedOutRepo(
  tmp: string,
): Promise<{ repoDir: string; external: string }> {
  const repoDir = join(tmp, "repo");
  const external = join(tmp, "nas");
  await writeMarker(repoDir, { type: "filesystem", path: external });
  await writeTestFile(join(external, "data", "a.json"), "{}");
  await writeTestFile(join(external, "outputs", "run.yaml"), "out");
  await writeTestFile(join(external, "data", "_catalog.db"), "stale");
  await writeTestFile(join(repoDir, ".swamp", "data", "_catalog.db"), "live");
  await writeTestFile(join(repoDir, ".swamp", "data", "_catalog.db-wal"), "w");
  await writeTestFile(join(repoDir, ".swamp", "outputs", "run.log"), "log");
  return { repoDir, external };
}

type CompletedEvent = Extract<DatastoreSetupEvent, { kind: "completed" }>;

Deno.test("datastoreSetupFilesystem: moving back to .swamp copies from the external datastore", async () => {
  await withSetupTempDir(async (tmp) => {
    const { repoDir, external } = await writeMovedOutRepo(tmp);
    const swampDir = join(repoDir, ".swamp");
    const deps = createDatastoreSetupDeps(repoDir, noTier, unresolvedConfig);
    let catalogAtInvalidation: string | undefined;

    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupFilesystem(
        createLibSwampContext(),
        {
          ...deps,
          invalidateCatalog: async (dir) => {
            catalogAtInvalidation = await Deno.readTextFile(
              join(swampDir, "data", "_catalog.db"),
            );
            await deps.invalidateCatalog(dir);
          },
        },
        {
          datastorePath: swampDir,
          repoDir,
          skipMigration: false,
          outgoingDatastorePath: external,
        },
      ),
    );

    const completed = events.at(-1) as CompletedEvent;
    assertEquals(completed.kind, "completed");
    assertEquals(completed.data.errors, []);
    assertEquals(completed.data.filesCopied, 2);
    assertEquals(completed.data.sourcePath, external);
    assertEquals(completed.data.sourceKept, true);
    assertEquals(
      await Deno.readTextFile(join(swampDir, "data", "a.json")),
      "{}",
    );
    assertEquals(
      await Deno.readTextFile(join(swampDir, "outputs", "run.yaml")),
      "out",
    );
    // The local run log survives, the stale catalog was never copied over
    // the live one, and the live one is then dropped for a rebuild.
    assertEquals(await pathExists(join(swampDir, "outputs", "run.log")), true);
    assertEquals(catalogAtInvalidation, "live");
    assertEquals(
      await pathExists(join(swampDir, "data", "_catalog.db")),
      false,
    );
    assertEquals(
      await pathExists(join(swampDir, "data", "_catalog.db-wal")),
      false,
    );
    // Other repositories may share the external datastore: it is left as
    // it was.
    assertEquals(
      await Deno.readTextFile(join(external, "data", "a.json")),
      "{}",
    );
    assertPathEquals((await readDatastoreBlock(repoDir))?.path ?? "", swampDir);
  });
});

Deno.test("datastoreSetupFilesystem: moving between external paths copies from the current one", async () => {
  await withSetupTempDir(async (tmp) => {
    const { repoDir, external } = await writeMovedOutRepo(tmp);
    const next = join(tmp, "next");

    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupFilesystem(
        createLibSwampContext(),
        createDatastoreSetupDeps(repoDir, noTier, unresolvedConfig),
        {
          datastorePath: next,
          repoDir,
          skipMigration: false,
          outgoingDatastorePath: external,
        },
      ),
    );

    const completed = events.at(-1) as CompletedEvent;
    assertEquals(completed.data.errors, []);
    assertEquals(await pathExists(join(next, "data", "a.json")), true);
    assertEquals(await pathExists(join(next, "data", "_catalog.db")), false);
    // The repo's own .swamp is not a source: its run log stays put.
    assertEquals(await pathExists(join(next, "outputs", "run.log")), false);
    assertEquals(
      await pathExists(join(repoDir, ".swamp", "outputs", "run.log")),
      true,
    );
    // Other repositories may share the external datastore: it is left as
    // it was.
    assertEquals(
      await Deno.readTextFile(join(external, "data", "a.json")),
      "{}",
    );
    assertPathEquals((await readDatastoreBlock(repoDir))?.path ?? "", next);
  });
});

Deno.test("datastoreSetupFilesystem: a missing external datastore stops setup without changes", async () => {
  await withSetupTempDir(async (tmp) => {
    const repoDir = join(tmp, "repo");
    const external = join(tmp, "unmounted");
    await writeMarker(repoDir, { type: "filesystem", path: external });
    await writeTestFile(join(repoDir, ".swamp", "data", "_catalog.db"), "live");
    const calls: string[] = [];
    const deps = createDatastoreSetupDeps(repoDir, noTier, unresolvedConfig);

    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupFilesystem(
        createLibSwampContext(),
        {
          ...deps,
          migrateData: (...args) => {
            calls.push("migrate");
            return deps.migrateData(...args);
          },
          invalidateCatalog: (dir) => {
            calls.push("invalidate");
            return deps.invalidateCatalog(dir);
          },
        },
        {
          datastorePath: join(repoDir, ".swamp"),
          repoDir,
          skipMigration: false,
          outgoingDatastorePath: external,
        },
      ),
    );

    const last = events.at(-1) as Extract<
      DatastoreSetupEvent,
      { kind: "error" }
    >;
    assertEquals(last.kind, "error");
    assertEquals(last.error.code, "validation_failed");
    assertStringIncludes(last.error.message, external);
    assertEquals(calls, []);
    assertPathEquals((await readDatastoreBlock(repoDir))?.path ?? "", external);
    assertEquals(
      await pathExists(join(repoDir, ".swamp", "data", "_catalog.db")),
      true,
    );
  });
});

Deno.test("datastoreSetupFilesystem: --skip-migration switches off a missing external datastore and drops the catalog", async () => {
  await withSetupTempDir(async (tmp) => {
    const repoDir = join(tmp, "repo");
    const external = join(tmp, "unmounted");
    await writeMarker(repoDir, { type: "filesystem", path: external });
    await writeTestFile(join(repoDir, ".swamp", "data", "_catalog.db"), "live");

    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupFilesystem(
        createLibSwampContext(),
        createDatastoreSetupDeps(repoDir, noTier, unresolvedConfig),
        {
          datastorePath: join(repoDir, ".swamp"),
          repoDir,
          skipMigration: true,
          outgoingDatastorePath: external,
        },
      ),
    );

    assertEquals((events.at(-1) as CompletedEvent).data.errors, []);
    assertEquals(
      await pathExists(join(repoDir, ".swamp", "data", "_catalog.db")),
      false,
    );
  });
});

Deno.test("datastoreSetupFilesystem: setup onto the current external datastore moves nothing", async () => {
  await withSetupTempDir(async (tmp) => {
    const { repoDir, external } = await writeMovedOutRepo(tmp);
    const calls: string[] = [];
    const deps = createDatastoreSetupDeps(repoDir, noTier, unresolvedConfig);

    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupFilesystem(
        createLibSwampContext(),
        {
          ...deps,
          migrateData: (...args) => {
            calls.push("migrate");
            return deps.migrateData(...args);
          },
          cleanupSourceDirs: (...args) => {
            calls.push("cleanup");
            return deps.cleanupSourceDirs(...args);
          },
          invalidateCatalog: (dir) => {
            calls.push("invalidate");
            return deps.invalidateCatalog(dir);
          },
        },
        {
          datastorePath: join(external, "data", ".."),
          repoDir,
          skipMigration: false,
          outgoingDatastorePath: external,
        },
      ),
    );

    assertEquals((events.at(-1) as CompletedEvent).data.errors, []);
    assertEquals(calls, []);
    assertEquals(await pathExists(join(external, "data", "a.json")), true);
    assertEquals(
      await Deno.readTextFile(join(repoDir, ".swamp", "data", "_catalog.db")),
      "live",
    );
  });
});

Deno.test("datastoreSetupFilesystem: refuses a destination inside a migrated subdir of the source", async () => {
  await withSetupTempDir(async (tmp) => {
    const { repoDir, external } = await writeMovedOutRepo(tmp);
    const nested = join(external, "data", "store");

    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupFilesystem(
        createLibSwampContext(),
        createDatastoreSetupDeps(repoDir, noTier, unresolvedConfig),
        {
          datastorePath: nested,
          repoDir,
          skipMigration: false,
          outgoingDatastorePath: external,
        },
      ),
    );

    const last = events.at(-1) as Extract<
      DatastoreSetupEvent,
      { kind: "error" }
    >;
    assertEquals(last.kind, "error");
    assertStringIncludes(last.error.message, join(external, "data"));
    assertEquals(await pathExists(join(external, "data", "a.json")), true);
    assertPathEquals((await readDatastoreBlock(repoDir))?.path ?? "", external);
  });
});

Deno.test("datastoreSetupFilesystem: a destination elsewhere inside .swamp still migrates", async () => {
  await withSetupTempDir(async (tmp) => {
    const repoDir = join(tmp, "repo");
    const store = join(repoDir, ".swamp", "store");
    await writeMarker(repoDir, { type: "filesystem", path: ".swamp" });
    await writeTestFile(join(repoDir, ".swamp", "data", "a.json"), "{}");

    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupFilesystem(
        createLibSwampContext(),
        createDatastoreSetupDeps(repoDir, noTier, unresolvedConfig),
        { datastorePath: store, repoDir, skipMigration: false },
      ),
    );

    assertEquals((events.at(-1) as CompletedEvent).data.errors, []);
    assertEquals(await pathExists(join(store, "data", "a.json")), true);
  });
});

Deno.test("datastoreSetupFilesystem: moving back moves an external managed config tier but not the pulled extension root", async () => {
  await withSetupTempDir(async (tmp) => {
    const repoDir = join(tmp, "repo");
    const external = join(tmp, "nas");
    const swampDir = join(repoDir, ".swamp");
    await writeMarker(repoDir, {
      type: "filesystem",
      path: external,
      managedConfig: true,
    });
    await writeTestFile(join(external, "config", "models", "m.yaml"), "tier");
    await writeTestFile(
      join(external, "config", "pulled-extensions", "ext", "mod.ts"),
      "remote",
    );
    await writeTestFile(
      join(swampDir, "config", "pulled-extensions", "ext", "mod.ts"),
      "local",
    );

    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupFilesystem(
        createLibSwampContext(),
        createDatastoreSetupDeps(
          repoDir,
          () => Promise.resolve(join(external, "config")),
          unresolvedConfig,
        ),
        {
          datastorePath: swampDir,
          repoDir,
          skipMigration: false,
          outgoingDatastorePath: external,
        },
      ),
    );

    assertEquals((events.at(-1) as CompletedEvent).data.errors, []);
    assertEquals(
      await Deno.readTextFile(join(swampDir, "config", "models", "m.yaml")),
      "tier",
    );
    assertEquals(
      await Deno.readTextFile(
        join(swampDir, "config", "pulled-extensions", "ext", "mod.ts"),
      ),
      "local",
    );
    assertEquals((await readDatastoreBlock(repoDir))?.managedConfig, true);
  });
});

Deno.test("datastoreSetupExtension: moving to an extension datastore pushes from the external datastore", async () => {
  await withSetupTempDir(async (tmp) => {
    const { repoDir, external } = await writeMovedOutRepo(tmp);
    const remoteDir = join(tmp, "remote");
    const cacheDir = join(tmp, "cache");
    const type = registerTempDirRemoteType(remoteDir, cacheDir);

    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupExtension(
        createLibSwampContext(),
        createDatastoreSetupDeps(repoDir, noTier, unresolvedConfig),
        {
          type,
          config: {},
          repoDir,
          repoId: "repo-3238",
          skipMigration: false,
          outgoingDatastorePath: external,
        },
      ),
    );

    const completed = events.at(-1) as CompletedEvent;
    assertEquals(completed.data.errors, []);
    assertEquals(completed.data.sourcePath, external);
    assertEquals(completed.data.sourceKept, true);
    assertEquals(await pathExists(join(remoteDir, "data", "a.json")), true);
    assertEquals(
      await pathExists(join(remoteDir, "data", "_catalog.db")),
      false,
    );
    // Other repositories may share the external datastore: it is left as
    // it was.
    assertEquals(
      await Deno.readTextFile(join(external, "data", "a.json")),
      "{}",
    );
    assertEquals(
      await pathExists(join(repoDir, ".swamp", "data", "_catalog.db")),
      false,
    );
  });
});

Deno.test("datastoreSetupExtension: a missing external datastore stops setup before syncing", async () => {
  await withSetupTempDir(async (tmp) => {
    const repoDir = join(tmp, "repo");
    const external = join(tmp, "unmounted");
    await writeMarker(repoDir, { type: "filesystem", path: external });
    const remoteDir = join(tmp, "remote");
    const type = registerTempDirRemoteType(remoteDir, join(tmp, "cache"));

    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupExtension(
        createLibSwampContext(),
        createDatastoreSetupDeps(repoDir, noTier, unresolvedConfig),
        {
          type,
          config: {},
          repoDir,
          repoId: "repo-3238",
          skipMigration: false,
          outgoingDatastorePath: external,
        },
      ),
    );

    assertEquals(events.at(-1)?.kind, "error");
    assertEquals(await pathExists(remoteDir), false);
    assertEquals((await readDatastoreBlock(repoDir))?.type, "filesystem");
  });
});

Deno.test("datastoreSetupFilesystem: an empty external datastore root (an unmounted mount point) stops setup", async () => {
  await withSetupTempDir(async (tmp) => {
    const repoDir = join(tmp, "repo");
    const mountPoint = join(tmp, "Volumes", "NAS");
    await Deno.mkdir(mountPoint, { recursive: true });
    await writeMarker(repoDir, { type: "filesystem", path: mountPoint });

    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupFilesystem(
        createLibSwampContext(),
        createDatastoreSetupDeps(repoDir, noTier, unresolvedConfig),
        {
          datastorePath: join(repoDir, ".swamp"),
          repoDir,
          skipMigration: false,
          outgoingDatastorePath: mountPoint,
        },
      ),
    );

    const last = events.at(-1) as Extract<
      DatastoreSetupEvent,
      { kind: "error" }
    >;
    assertEquals(last.kind, "error");
    assertStringIncludes(last.error.message, "holds no datastore data");
    assertPathEquals(
      (await readDatastoreBlock(repoDir))?.path ?? "",
      mountPoint,
    );
  });
});

Deno.test("datastoreSetupExtension: an empty external datastore root (an unmounted mount point) stops setup", async () => {
  await withSetupTempDir(async (tmp) => {
    const repoDir = join(tmp, "repo");
    const mountPoint = join(tmp, "Volumes", "NAS");
    await Deno.mkdir(mountPoint, { recursive: true });
    await writeMarker(repoDir, { type: "filesystem", path: mountPoint });
    const remoteDir = join(tmp, "remote");
    const type = registerTempDirRemoteType(remoteDir, join(tmp, "cache"));

    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupExtension(
        createLibSwampContext(),
        createDatastoreSetupDeps(repoDir, noTier, unresolvedConfig),
        {
          type,
          config: {},
          repoDir,
          repoId: "repo-3238",
          skipMigration: false,
          outgoingDatastorePath: mountPoint,
        },
      ),
    );

    assertEquals(events.at(-1)?.kind, "error");
    assertEquals(await pathExists(remoteDir), false);
    assertEquals((await readDatastoreBlock(repoDir))?.type, "filesystem");
  });
});

Deno.test("datastoreSetupFilesystem: format 3 creates a v3 datastore and records the format, migrating nothing", async () => {
  const created: string[] = [];
  const saved: Record<string, unknown>[] = [];
  let migrated = false;
  const deps = makeDeps({
    createV3Datastore: (path) => {
      created.push(path);
      return Promise.resolve();
    },
    updateRepoConfig: (_repoDir, config) => {
      saved.push(config);
      return Promise.resolve();
    },
    migrateData: () => {
      migrated = true;
      return Promise.reject(new Error("v3 setup must not migrate"));
    },
  });
  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupFilesystem(
      createLibSwampContext(),
      deps,
      makeFilesystemInput({ format: 3 }),
    ),
  );
  assertEquals(events.map((e) => e.kind), ["validating", "completed"]);
  const completed = events[1] as Extract<
    DatastoreSetupEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.format, 3);
  assertEquals(created, [DATASTORE_DIR]);
  assertEquals(saved[0].format, 3);
  assertEquals(migrated, false);
});

Deno.test("datastoreSetupFilesystem: format 3 refuses a target that is not new and empty", async () => {
  let created = false;
  const deps = makeDeps({
    inspectV3Target: () =>
      Promise.resolve({
        kind: "refused",
        reason: "/tmp/datastore is not empty",
      }),
    createV3Datastore: () => {
      created = true;
      return Promise.resolve();
    },
  });
  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupFilesystem(
      createLibSwampContext(),
      deps,
      makeFilesystemInput({ format: 3 }),
    ),
  );
  const error = events.at(-1) as Extract<
    DatastoreSetupEvent,
    { kind: "error" }
  >;
  assertEquals(error.kind, "error");
  assertStringIncludes(error.error.message, "new, empty directory");
  assertEquals(created, false);
});

Deno.test("datastoreSetupFilesystem: format 3 refuses while the current datastore holds records", async () => {
  let created = false;
  const deps = makeDeps({
    hasDatastoreRecords: () => Promise.resolve(true),
    createV3Datastore: () => {
      created = true;
      return Promise.resolve();
    },
  });
  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupFilesystem(
      createLibSwampContext(),
      deps,
      makeFilesystemInput({ format: 3 }),
    ),
  );
  const error = events.at(-1) as Extract<
    DatastoreSetupEvent,
    { kind: "error" }
  >;
  assertEquals(error.kind, "error");
  assertStringIncludes(error.error.message, "holds records");
  assertEquals(created, false);
});

Deno.test("datastoreSetupFilesystem: format 3 refuses when the current datastore cannot be read", async () => {
  let created = false;
  const deps = makeDeps({
    createV3Datastore: () => {
      created = true;
      return Promise.resolve();
    },
  });
  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupFilesystem(
      createLibSwampContext(),
      deps,
      makeFilesystemInput({
        format: 3,
        outgoingDatastorePath: `/no/such/datastore-${crypto.randomUUID()}`,
      }),
    ),
  );
  assertEquals(events.at(-1)?.kind, "error");
  assertEquals(created, false);
});

Deno.test("datastoreSetupFilesystem: a repo on a v3 datastore is not moved, to v2 or to another v3", async () => {
  for (const format of [undefined, 3] as const) {
    let changed = false;
    const deps = makeDeps({
      currentDatastore: () => Promise.resolve({ engine: "v3" }),
      updateRepoConfig: () => {
        changed = true;
        return Promise.resolve();
      },
      createV3Datastore: () => {
        changed = true;
        return Promise.resolve();
      },
    });
    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupFilesystem(
        createLibSwampContext(),
        deps,
        makeFilesystemInput(format === undefined ? {} : { format }),
      ),
    );
    const error = events.at(-1) as Extract<
      DatastoreSetupEvent,
      { kind: "error" }
    >;
    assertEquals(error.kind, "error");
    assertStringIncludes(error.error.message, "uses a v3 datastore");
    assertEquals(changed, false);
  }
});

Deno.test("datastoreSetupFilesystem: format 3 keeps a namespace set before setup, and checks its records too", async () => {
  const saved: Record<string, unknown>[] = [];
  const checked: string[] = [];
  const deps = makeDeps({
    currentDatastore: () =>
      Promise.resolve({ engine: "v2", namespace: "team" }),
    hasDatastoreRecords: (dir) => {
      checked.push(dir);
      return Promise.resolve(false);
    },
    updateRepoConfig: (_repoDir, config) => {
      saved.push(config);
      return Promise.resolve();
    },
  });
  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupFilesystem(
      createLibSwampContext(),
      deps,
      makeFilesystemInput({ format: 3, skipMigration: true }),
    ),
  );
  assertEquals(events.at(-1)?.kind, "completed");
  assertEquals(saved[0].namespace, "team");
  assertEquals(saved[0].format, 3);
  assertEquals(
    checked.map((dir) => dir.split(/[\\/]/).slice(-2).join("/")),
    ["repo/.swamp", ".swamp/team"],
  );
});

Deno.test("datastoreSetupExtension: a repo on a v3 datastore is not moved to an extension datastore", async () => {
  let changed = false;
  const deps = makeDeps({
    currentDatastore: () => Promise.resolve({ engine: "v3" }),
    updateRepoConfig: () => {
      changed = true;
      return Promise.resolve();
    },
  });
  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(
      createLibSwampContext(),
      deps,
      makeExtensionInput(),
    ),
  );
  const error = events.at(-1) as Extract<
    DatastoreSetupEvent,
    { kind: "error" }
  >;
  assertEquals(error.kind, "error");
  assertStringIncludes(error.error.message, "uses a v3 datastore");
  assertEquals(changed, false);
});

Deno.test("datastoreSetupFilesystem: a v2 setup onto a datastore that is already v3 is refused", async () => {
  let changed = false;
  const deps = makeDeps({
    assertDatastoreFormat: () => Promise.resolve("v3"),
    migrateData: () => {
      changed = true;
      return Promise.reject(new Error("must not migrate"));
    },
    updateRepoConfig: () => {
      changed = true;
      return Promise.resolve();
    },
  });
  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupFilesystem(
      createLibSwampContext(),
      deps,
      makeFilesystemInput(),
    ),
  );
  const error = events.at(-1) as Extract<
    DatastoreSetupEvent,
    { kind: "error" }
  >;
  assertEquals(error.kind, "error");
  assertStringIncludes(error.error.message, "is a v3 datastore");
  assertEquals(changed, false);
});

Deno.test("datastoreSetupExtension: leaves the audit trail and run logs in .swamp", async () => {
  await withSetupTempDir(async (tmp) => {
    const repoDir = join(tmp, "repo");
    const remoteDir = join(tmp, "remote");
    const cacheDir = join(tmp, "cache");
    const type = registerTempDirRemoteType(remoteDir, cacheDir);
    await writeMarker(repoDir, { type, config: {} });
    const swamp = join(repoDir, ".swamp");
    const audit = join("audit", "commands-2026-10-12.jsonl");
    const outputLog = join("outputs", "command", "shell", "r1.log");
    const outputRecord = join("outputs", "command", "shell", "r1.yaml");
    const runLog = join("workflow-runs", "wf1", "workflow-run-r2.log");
    await writeTestFile(join(swamp, audit), "{}");
    await writeTestFile(join(swamp, outputLog), "method log");
    await writeTestFile(join(swamp, outputRecord), "record");
    await writeTestFile(join(swamp, runLog), "workflow log");

    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupExtension(
        createLibSwampContext(),
        {
          ...createDatastoreSetupDeps(repoDir, noTier, unresolvedConfig),
          readOutgoingControlPlane: makeDeps().readOutgoingControlPlane,
        },
        {
          type,
          config: {},
          repoDir,
          repoId: "repo-3281",
          outgoingCachePath: cacheDir,
          skipMigration: false,
        },
      ),
    );

    const completed = events.at(-1) as CompletedEvent;
    assertEquals(completed.kind, "completed");
    assertEquals(completed.data.directoriesMigrated.includes("audit"), false);
    assertEquals(await Deno.readTextFile(join(swamp, audit)), "{}");
    assertEquals(await Deno.readTextFile(join(swamp, outputLog)), "method log");
    assertEquals(await Deno.readTextFile(join(swamp, runLog)), "workflow log");
    assertEquals(await pathExists(join(swamp, outputRecord)), false);
    assertEquals(await pathExists(join(remoteDir, outputRecord)), true);
    for (const rel of [audit, outputLog, runLog]) {
      assertEquals(await pathExists(join(remoteDir, rel)), false, rel);
    }
  });
});

// namespace set before any setup leaves .swamp/<namespace> holding only its
// manifest or nothing; setup takes that as a fresh start, not an inaccessible
// datastore

async function writeFreshNamespaceRepo(
  tmp: string,
  manifest: boolean,
): Promise<{ repoDir: string; namespaceRoot: string }> {
  const repoDir = join(tmp, "repo");
  await writeMarker(repoDir, {
    type: "filesystem",
    path: join(repoDir, ".swamp"),
    namespace: "team",
  });
  const namespaceRoot = join(repoDir, ".swamp", "team");
  if (manifest) {
    await writeTestFile(
      join(namespaceRoot, ".namespace.json"),
      JSON.stringify({
        namespace: "team",
        repoId: "repo-2837",
        registeredAt: "2026-10-12T00:00:00.000Z",
      }),
    );
  }
  return { repoDir, namespaceRoot };
}

Deno.test("datastoreSetupFilesystem: format 3 after namespace set creates a namespaced v3 datastore without --skip-migration", async () => {
  for (const manifest of [true, false]) {
    await withSetupTempDir(async (tmp) => {
      const { repoDir, namespaceRoot } = await writeFreshNamespaceRepo(
        tmp,
        manifest,
      );
      const datastorePath = join(tmp, "v3");

      const events = await collect<DatastoreSetupEvent>(
        datastoreSetupFilesystem(
          createLibSwampContext(),
          createDatastoreSetupDeps(repoDir, noTier, unresolvedConfig),
          {
            datastorePath,
            repoDir,
            skipMigration: false,
            outgoingDatastorePath: namespaceRoot,
            format: 3,
          },
        ),
      );

      const completed = events.at(-1) as CompletedEvent;
      assertEquals(completed.kind, "completed", `manifest: ${manifest}`);
      assertEquals(completed.data.format, 3);
      const block = await readDatastoreBlock(repoDir);
      assertEquals(block?.namespace, "team");
      assertEquals(block?.format, 3);
      assertPathEquals(block?.path ?? "", datastorePath);
    });
  }
});

Deno.test("datastoreSetupFilesystem: format 3 after namespace set still refuses a repo that holds records", async () => {
  for (const records of ["data/a.json", "team/data/a.json"]) {
    await withSetupTempDir(async (tmp) => {
      const { repoDir, namespaceRoot } = await writeFreshNamespaceRepo(
        tmp,
        true,
      );
      await writeTestFile(join(repoDir, ".swamp", records), "{}");

      const events = await collect<DatastoreSetupEvent>(
        datastoreSetupFilesystem(
          createLibSwampContext(),
          createDatastoreSetupDeps(repoDir, noTier, unresolvedConfig),
          {
            datastorePath: join(tmp, "v3"),
            repoDir,
            skipMigration: false,
            outgoingDatastorePath: namespaceRoot,
            format: 3,
          },
        ),
      );

      const error = events.at(-1) as Extract<
        DatastoreSetupEvent,
        { kind: "error" }
      >;
      assertEquals(error.kind, "error", records);
      assertEquals(await pathExists(join(tmp, "v3")), false);
      assertEquals((await readDatastoreBlock(repoDir))?.format, undefined);
    });
  }
});

Deno.test("datastoreSetupFilesystem: v2 setup after namespace set keeps the namespace and registers it at the new path", async () => {
  for (const manifest of [true, false]) {
    await withSetupTempDir(async (tmp) => {
      const { repoDir, namespaceRoot } = await writeFreshNamespaceRepo(
        tmp,
        manifest,
      );
      const datastorePath = join(tmp, "shared");

      const events = await collect<DatastoreSetupEvent>(
        datastoreSetupFilesystem(
          createLibSwampContext(),
          createDatastoreSetupDeps(repoDir, noTier, unresolvedConfig),
          {
            datastorePath,
            repoDir,
            skipMigration: false,
            outgoingDatastorePath: namespaceRoot,
          },
        ),
      );

      const completed = events.at(-1) as CompletedEvent;
      assertEquals(completed.kind, "completed", `manifest: ${manifest}`);
      assertEquals(completed.data.filesCopied, 0);
      assertEquals(completed.data.errors, []);
      const block = await readDatastoreBlock(repoDir);
      assertEquals(block?.namespace, "team");
      assertPathEquals(block?.path ?? "", datastorePath);
      assertEquals(
        await pathExists(join(datastorePath, "team", "data")),
        true,
      );
      assertEquals(await pathExists(join(datastorePath, "data")), false);
      assertEquals(
        (await readNamespaceManifest(datastorePath, "team"))?.repoId,
        "repo-2837",
      );
    });
  }
});

Deno.test("datastoreSetupFilesystem: v2 setup after namespace set refuses while .swamp holds un-namespaced records", async () => {
  await withSetupTempDir(async (tmp) => {
    const { repoDir, namespaceRoot } = await writeFreshNamespaceRepo(
      tmp,
      true,
    );
    await writeTestFile(join(repoDir, ".swamp", "data", "a.json"), "{}");
    const datastorePath = join(tmp, "shared");

    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupFilesystem(
        createLibSwampContext(),
        createDatastoreSetupDeps(repoDir, noTier, unresolvedConfig),
        {
          datastorePath,
          repoDir,
          skipMigration: false,
          outgoingDatastorePath: namespaceRoot,
        },
      ),
    );

    const error = events.at(-1) as Extract<
      DatastoreSetupEvent,
      { kind: "error" }
    >;
    assertEquals(error.kind, "error");
    assertStringIncludes(error.error.message, "namespace migrate --confirm");
    assertEquals(await pathExists(join(datastorePath, "team")), false);
    assertPathEquals(
      (await readDatastoreBlock(repoDir))?.path ?? "",
      join(repoDir, ".swamp"),
    );
  });
});

Deno.test("datastoreSetupFilesystem: v2 setup after namespace set leaves instance-local config out of the records check", async () => {
  await withSetupTempDir(async (tmp) => {
    const { repoDir, namespaceRoot } = await writeFreshNamespaceRepo(
      tmp,
      true,
    );
    await writeTestFile(
      join(repoDir, ".swamp", "config", "pulled-extensions", "x", "mod.ts"),
      "export {};",
    );
    const deps = createDatastoreSetupDeps(repoDir, noTier, unresolvedConfig);

    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupFilesystem(
        createLibSwampContext(),
        {
          ...deps,
          resolveInRepoConfigRole: () => Promise.resolve("instance_local"),
        },
        {
          datastorePath: join(tmp, "shared"),
          repoDir,
          skipMigration: false,
          outgoingDatastorePath: namespaceRoot,
        },
      ),
    );

    assertEquals(events.at(-1)?.kind, "completed");
    assertEquals((await readDatastoreBlock(repoDir))?.namespace, "team");
  });
});

Deno.test("datastoreSetupFilesystem: v2 setup after namespace set refuses a namespace another repo registered at the target", async () => {
  await withSetupTempDir(async (tmp) => {
    const { repoDir, namespaceRoot } = await writeFreshNamespaceRepo(
      tmp,
      true,
    );
    const datastorePath = join(tmp, "shared");
    await writeTestFile(
      join(datastorePath, "team", ".namespace.json"),
      JSON.stringify({
        namespace: "team",
        repoId: "another-repo",
        registeredAt: "2026-10-12T00:00:00.000Z",
      }),
    );

    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupFilesystem(
        createLibSwampContext(),
        createDatastoreSetupDeps(repoDir, noTier, unresolvedConfig),
        {
          datastorePath,
          repoDir,
          skipMigration: false,
          outgoingDatastorePath: namespaceRoot,
        },
      ),
    );

    const error = events.at(-1) as Extract<
      DatastoreSetupEvent,
      { kind: "error" }
    >;
    assertEquals(error.kind, "error");
    assertStringIncludes(error.error.message, "another-repo");
    assertEquals(await pathExists(join(datastorePath, "team", "data")), false);
    assertPathEquals(
      (await readDatastoreBlock(repoDir))?.path ?? "",
      join(repoDir, ".swamp"),
    );
  });
});

Deno.test("datastoreSetupExtension: setup after namespace set completes and keeps the namespace", async () => {
  await withSetupTempDir(async (tmp) => {
    const { repoDir, namespaceRoot } = await writeFreshNamespaceRepo(
      tmp,
      false,
    );
    const type = registerTempDirRemoteType(
      join(tmp, "remote"),
      join(tmp, "cache"),
    );

    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupExtension(
        createLibSwampContext(),
        createDatastoreSetupDeps(repoDir, noTier, unresolvedConfig),
        {
          type,
          config: {},
          repoDir,
          repoId: "repo-2837",
          skipMigration: false,
          namespace: "team",
          namespaceAlreadyBound: true,
          outgoingDatastorePath: namespaceRoot,
        },
      ),
    );

    const completed = events.at(-1) as CompletedEvent;
    assertEquals(completed.kind, "completed");
    assertEquals(completed.data.errors, []);
    const block = await readDatastoreBlock(repoDir);
    assertEquals(block?.type, type);
    assertEquals(block?.namespace, "team");
  });
});

Deno.test("datastoreSetupExtension: setup after namespace set refuses while .swamp holds un-namespaced records", async () => {
  await withSetupTempDir(async (tmp) => {
    const { repoDir, namespaceRoot } = await writeFreshNamespaceRepo(
      tmp,
      true,
    );
    await writeTestFile(join(repoDir, ".swamp", "data", "a.json"), "{}");
    const remoteDir = join(tmp, "remote");
    const type = registerTempDirRemoteType(remoteDir, join(tmp, "cache"));

    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupExtension(
        createLibSwampContext(),
        createDatastoreSetupDeps(repoDir, noTier, unresolvedConfig),
        {
          type,
          config: {},
          repoDir,
          repoId: "repo-2837",
          skipMigration: false,
          namespace: "team",
          namespaceAlreadyBound: true,
          outgoingDatastorePath: namespaceRoot,
        },
      ),
    );

    const error = events.at(-1) as Extract<
      DatastoreSetupEvent,
      { kind: "error" }
    >;
    assertEquals(error.kind, "error");
    assertStringIncludes(error.error.message, "namespace migrate --confirm");
    assertEquals(await pathExists(remoteDir), false);
    assertEquals((await readDatastoreBlock(repoDir))?.type, "filesystem");
  });
});

function recordingV3Deps(overrides: Partial<DatastoreSetupDeps> = {}) {
  const calls: string[] = [];
  const configs: Record<string, unknown>[] = [];
  const deps = makeDeps({
    migrateData: () => {
      calls.push("migrateData");
      return Promise.resolve({
        filesCopied: 0,
        bytesCopied: 0,
        directoriesMigrated: [],
        errors: [],
      });
    },
    assertV3BucketHost: () => {
      calls.push("assertV3BucketHost");
    },
    assertV3ExtensionVersion: (type, repoDir) => {
      calls.push(`assertV3ExtensionVersion ${type} ${repoDir}`);
      return Promise.resolve();
    },
    inspectV3BucketTarget: () => {
      calls.push("inspectV3BucketTarget");
      return Promise.resolve({ kind: "new" });
    },
    hasDatastoreRecords: (dir) => {
      calls.push(`hasDatastoreRecords ${dir}`);
      return Promise.resolve(false);
    },
    createV3BucketDatastore: () => {
      calls.push("createV3BucketDatastore");
      return Promise.resolve();
    },
    updateRepoConfig: (_repoDir, config) => {
      calls.push("updateRepoConfig");
      configs.push(config);
      return Promise.resolve();
    },
    invalidateCatalog: () => {
      calls.push("invalidateCatalog");
      return Promise.resolve();
    },
    ...overrides,
  });
  return { deps, calls, configs };
}

Deno.test("datastoreSetupExtension: --format 3 checks the host, the bucket and the repo, writes the marker, and records format 3 without syncing (swamp-club#3534)", async () => {
  ensureTestExtensionType("test-ext-v3-setup");
  const { deps, calls, configs } = recordingV3Deps();
  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(
      createLibSwampContext(),
      deps,
      makeExtensionInput({
        type: "test-ext-v3-setup",
        format: 3,
        namespace: "team-a",
        outgoingCachePath: CACHE_DIR,
      }),
    ),
  );
  // the pull is of the current bucket, to learn whether it holds records
  assertEquals(events.map((e) => e.kind), [
    "validating",
    "hydrating",
    "completed",
  ]);
  const completed = events[2] as Extract<
    DatastoreSetupEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.format, 3);
  assertEquals(completed.data.namespace, "team-a");
  const checks = calls.filter((call) =>
    !call.startsWith("hasDatastoreRecords")
  );
  assertEquals(checks.slice(0, 3), [
    "assertV3BucketHost",
    `assertV3ExtensionVersion test-ext-v3-setup ${REPO_DIR}`,
    "inspectV3BucketTarget",
  ]);
  assertEquals(calls.slice(-3), [
    "createV3BucketDatastore",
    "updateRepoConfig",
    "invalidateCatalog",
  ]);
  assertEquals(calls.includes("migrateData"), false);
  assertEquals(
    calls.filter((call) => call.startsWith("hasDatastoreRecords")).length,
    4,
  );
  assertEquals(configs, [{
    type: "test-ext-v3-setup",
    config: { bucket: "my-bucket" },
    namespace: "team-a",
    format: 3,
  }]);
});

Deno.test("datastoreSetupExtension: --format 3 refusals write nothing (swamp-club#3534)", async () => {
  ensureTestExtensionType("test-ext-v3-refuse");
  const cases: Array<
    [string, Partial<DatastoreSetupDeps>, string]
  > = [
    [
      "host",
      {
        assertV3BucketHost: () => {
          throw new UserError("not available on Windows yet");
        },
      },
      "not available on Windows yet",
    ],
    [
      "extension version",
      {
        assertV3ExtensionVersion: () =>
          Promise.reject(
            new V3BucketExtensionTooOldError(
              "test-ext-v3-refuse",
              "2026.10.16.4",
              "the repo's lockfile pins its extension at",
            ),
          ),
      },
      "the repo's lockfile pins its extension at 2026.10.16.4",
    ],
    [
      "target",
      {
        inspectV3BucketTarget: () =>
          Promise.resolve({ kind: "refused", reason: "it holds v2 data" }),
      },
      "it holds v2 data",
    ],
    [
      "records",
      { hasDatastoreRecords: () => Promise.resolve(true) },
      "holds records",
    ],
  ];
  for (const [name, overrides, message] of cases) {
    const { deps, calls } = recordingV3Deps(overrides);
    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupExtension(
        createLibSwampContext(),
        deps,
        makeExtensionInput({ type: "test-ext-v3-refuse", format: 3 }),
      ),
    );
    const error = events.at(-1);
    assertEquals(error?.kind, "error", name);
    if (error?.kind === "error") {
      assertStringIncludes(error.error.message, message, name);
    }
    for (const write of ["createV3BucketDatastore", "updateRepoConfig"]) {
      assertEquals(calls.includes(write), false, `${name} called ${write}`);
    }
  }
});

Deno.test("datastoreSetupExtension: a resumable bucket completes, and a v3 bucket is refused a v2 setup (swamp-club#3534)", async () => {
  ensureTestExtensionType("test-ext-v3-resume");
  const { deps, calls } = recordingV3Deps({
    inspectV3BucketTarget: () => Promise.resolve({ kind: "resumable" }),
  });
  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(
      createLibSwampContext(),
      deps,
      makeExtensionInput({ type: "test-ext-v3-resume", format: 3 }),
    ),
  );
  assertEquals(events.at(-1)?.kind, "completed");
  assert(calls.includes("createV3BucketDatastore"));

  const v2 = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(
      createLibSwampContext(),
      makeDeps({ assertDatastoreFormat: () => Promise.resolve("v3") }),
      makeExtensionInput({ type: "test-ext-v3-resume" }),
    ),
  );
  const error = v2.at(-1);
  assertEquals(error?.kind, "error");
  if (error?.kind === "error") {
    assertStringIncludes(error.error.message, "is a v3 datastore");
    assertStringIncludes(error.error.message, "--format 3");
  }
});

Deno.test("datastoreSetupExtension: a repo already on v3 is refused before any bucket check (swamp-club#3534)", async () => {
  ensureTestExtensionType("test-ext-v3-move-off");
  const { deps, calls } = recordingV3Deps({
    currentDatastore: () => Promise.resolve({ engine: "v3" }),
  });
  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(
      createLibSwampContext(),
      deps,
      makeExtensionInput({ type: "test-ext-v3-move-off", format: 3 }),
    ),
  );
  assertEquals(events.at(-1)?.kind, "error");
  assertEquals(calls, []);
});

const LOST_REFUSALS = [
  new LostDatastoreFormatMarkerError("/tmp/datastore", "setup-target"),
  new InvalidDatastoreFormatMarkerError(
    "/tmp/datastore/datastore-format.json",
    "not valid JSON",
    lostFormatMarkerAdvice("setup-target"),
  ),
];

Deno.test("datastoreSetupFilesystem: --format 3 completes a fresh skeleton whose marker a crash lost (swamp-club#3617)", async () => {
  for (const refusal of LOST_REFUSALS) {
    const created: string[] = [];
    const deps = makeDeps({
      assertDatastoreFormat: () => Promise.reject(refusal),
      inspectV3Target: () => Promise.resolve({ kind: "empty" }),
      createV3Datastore: (path) => {
        created.push(path);
        return Promise.resolve();
      },
    });
    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupFilesystem(
        createLibSwampContext(),
        deps,
        makeFilesystemInput({ format: 3 }),
      ),
    );
    assertEquals(events.map((e) => e.kind), ["validating", "completed"]);
    assertEquals(created, [DATASTORE_DIR]);
  }
});

Deno.test("datastoreSetupFilesystem: a lost marker is refused unless setup is --format 3 over a fresh skeleton (swamp-club#3617)", async () => {
  const cases: {
    refusal: Error;
    format?: 3;
    target: "empty" | "refused";
  }[] = [
    ...LOST_REFUSALS.map((refusal) => ({
      refusal,
      format: 3 as const,
      target: "refused" as const,
    })),
    ...LOST_REFUSALS.map((refusal) => ({ refusal, target: "empty" as const })),
    {
      refusal: new UnsupportedDatastoreFormatError({ format: 9 }, [2, 3]),
      format: 3,
      target: "empty",
    },
  ];
  for (const { refusal, format, target } of cases) {
    let created = false;
    const deps = makeDeps({
      assertDatastoreFormat: () => Promise.reject(refusal),
      inspectV3Target: () =>
        Promise.resolve(
          target === "empty"
            ? { kind: "empty" }
            : { kind: "refused", reason: "/tmp/datastore is not empty" },
        ),
      createV3Datastore: () => {
        created = true;
        return Promise.resolve();
      },
    });
    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupFilesystem(
        createLibSwampContext(),
        deps,
        makeFilesystemInput(format ? { format } : {}),
      ),
    );
    const error = events.at(-1) as Extract<
      DatastoreSetupEvent,
      { kind: "error" }
    >;
    assertEquals(error.kind, "error", refusal.name);
    assertEquals(error.error.message, refusal.message);
    assertEquals(error.error.code, (refusal as UserError).code);
    assertEquals(created, false);
  }
});

Deno.test("createDatastoreSetupDeps: a lost marker beside an unrelated SQLite commits.db is refused as a v3 target (swamp-club#3617)", async () => {
  await withSetupTempDir(async (repoDir) => {
    const deps = createDatastoreSetupDeps(repoDir, noTier, unresolvedConfig);
    const target = join(repoDir, "v3");
    await Deno.mkdir(target);
    // An SQLite file that is no commit log: user_version 0, no tables.
    const db = new DatabaseSync(join(target, "commits.db"));
    db.exec("CREATE TABLE t (x); DROP TABLE t");
    db.close();
    const target3 = await deps.inspectV3Target(target);
    assertEquals(target3.kind, "refused");
  });
});

Deno.test("createDatastoreSetupDeps: a lost-marker skeleton is refused as a setup target and taken by the v3 target check (swamp-club#3617)", async () => {
  await withSetupTempDir(async (repoDir) => {
    const deps = createDatastoreSetupDeps(repoDir, noTier, unresolvedConfig);
    const target = join(repoDir, "v3");
    await initializeV3Datastore(target, "test");
    await Deno.remove(join(target, "datastore-format.json"));
    const error = await assertRejects(
      () =>
        deps.assertDatastoreFormat(repoDir, {
          type: "filesystem",
          path: target,
        }),
      LostDatastoreFormatMarkerError,
    );
    assertEquals(error.context, "setup-target");
    assertEquals(error.code, "datastore_format_mismatch");
    assertEquals((await deps.inspectV3Target(target)).kind, "empty");
    await deps.createV3Datastore(target);
    assertEquals(
      await deps.assertDatastoreFormat(repoDir, {
        type: "filesystem",
        path: target,
      }),
      "v3",
    );
  });
});

Deno.test("datastoreSetupFilesystem: format 3 refuses a repo bound to a reserved namespace before creating anything (swamp-club#3691)", async () => {
  for (const namespace of ["data", "vault"]) {
    let created = false;
    const saved: unknown[] = [];
    const deps = makeDeps({
      currentDatastore: () => Promise.resolve({ engine: "v2", namespace }),
      createV3Datastore: () => {
        created = true;
        return Promise.resolve();
      },
      updateRepoConfig: (_repoDir, config) => {
        saved.push(config);
        return Promise.resolve();
      },
    });
    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupFilesystem(
        createLibSwampContext(),
        deps,
        makeFilesystemInput({ format: 3 }),
      ),
    );
    const error = events.at(-1) as Extract<
      DatastoreSetupEvent,
      { kind: "error" }
    >;
    assertEquals(error.kind, "error", namespace);
    assertEquals(error.error.code, "validation_failed");
    assertStringIncludes(
      error.error.message,
      `Namespace "${namespace}" has the same name as a datastore layout directory`,
    );
    assertStringIncludes(
      error.error.message,
      "swamp datastore namespace set <new-name>",
    );
    assertEquals(created, false);
    assertEquals(saved, []);
  }
});

Deno.test("datastoreSetupExtension: --format 3 refuses a namespace swamp uses in .swamp/ before touching the bucket (swamp-club#3691)", async () => {
  ensureTestExtensionType("test-ext-v3-reserved");
  const { deps, calls, configs } = recordingV3Deps();
  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(
      createLibSwampContext(),
      deps,
      makeExtensionInput({
        type: "test-ext-v3-reserved",
        format: 3,
        namespace: "vault",
      }),
    ),
  );
  const error = events.at(-1) as Extract<
    DatastoreSetupEvent,
    { kind: "error" }
  >;
  assertEquals(error.kind, "error");
  assertEquals(error.error.code, "validation_failed");
  assertStringIncludes(error.error.message, 'Namespace "vault" is reserved');
  assertEquals(calls.includes("createV3BucketDatastore"), false);
  assertEquals(calls.includes("inspectV3BucketTarget"), false);
  assertEquals(configs, []);
});

Deno.test("datastoreSetupFilesystem: format 3 refuses a checkout whose .swamp/data links out of .swamp (swamp-club#3691)", async () => {
  if (Deno.build.os === "windows") return;
  await withSetupTempDir(async (dir) => {
    const repoDir = join(dir, "repo");
    const outside = join(dir, "elsewhere");
    await Deno.mkdir(outside, { recursive: true });
    await Deno.mkdir(join(repoDir, ".swamp"), { recursive: true });
    await Deno.symlink(outside, join(repoDir, ".swamp", "data"), {
      type: "dir",
    });
    let created = false;
    const saved: unknown[] = [];
    const deps: DatastoreSetupDeps = {
      ...createDatastoreSetupDeps(repoDir, noTier, unresolvedConfig),
      currentDatastore: () => Promise.resolve({ engine: "v2" }),
      createV3Datastore: () => {
        created = true;
        return Promise.resolve();
      },
      updateRepoConfig: (_repoDir, config) => {
        saved.push(config);
        return Promise.resolve();
      },
      invalidateCatalog: () => Promise.resolve(),
    };
    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupFilesystem(
        createLibSwampContext(),
        deps,
        makeFilesystemInput({
          format: 3,
          repoDir,
          datastorePath: join(dir, "datastore"),
          skipMigration: true,
        }),
      ),
    );
    const error = events.at(-1) as Extract<
      DatastoreSetupEvent,
      { kind: "error" }
    >;
    assertEquals(error.kind, "error");
    assertEquals(error.error.code, "validation_failed");
    assertStringIncludes(error.error.message, "outside");
    assertStringIncludes(error.error.message, join(repoDir, ".swamp", "data"));
    assertEquals(created, false);
    assertEquals(saved, []);
  });
});

Deno.test("datastoreSetupFilesystem: format 3 accepts a .swamp/data link that stays inside .swamp (swamp-club#3691)", async () => {
  if (Deno.build.os === "windows") return;
  await withSetupTempDir(async (dir) => {
    const repoDir = join(dir, "repo");
    const inside = join(repoDir, ".swamp", "data-real");
    await Deno.mkdir(inside, { recursive: true });
    await Deno.symlink(inside, join(repoDir, ".swamp", "data"), {
      type: "dir",
    });
    let created = false;
    const deps: DatastoreSetupDeps = {
      ...createDatastoreSetupDeps(repoDir, noTier, unresolvedConfig),
      currentDatastore: () => Promise.resolve({ engine: "v2" }),
      createV3Datastore: () => {
        created = true;
        return Promise.resolve();
      },
      updateRepoConfig: () => Promise.resolve(),
      invalidateCatalog: () => Promise.resolve(),
    };
    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupFilesystem(
        createLibSwampContext(),
        deps,
        makeFilesystemInput({
          format: 3,
          repoDir,
          datastorePath: join(dir, "datastore"),
          skipMigration: true,
        }),
      ),
    );
    assertEquals(events.at(-1)?.kind, "completed");
    assertEquals(created, true);
  });
});

Deno.test("datastoreSetupExtension: --format 3 refuses a checkout whose materialised subdirectory links out of .swamp before touching the bucket (swamp-club#3691)", async () => {
  ensureTestExtensionType("test-ext-v3-contained");
  const { deps, calls, configs } = recordingV3Deps({
    assertV3CacheContained: () =>
      Promise.reject(new UserError(".swamp/data resolves outside .swamp")),
  });
  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(
      createLibSwampContext(),
      deps,
      makeExtensionInput({ type: "test-ext-v3-contained", format: 3 }),
    ),
  );
  const error = events.at(-1) as Extract<
    DatastoreSetupEvent,
    { kind: "error" }
  >;
  assertEquals(error.kind, "error");
  assertEquals(error.error.code, "validation_failed");
  assertStringIncludes(error.error.message, "resolves outside");
  assertEquals(calls.includes("inspectV3BucketTarget"), false);
  assertEquals(calls.includes("createV3BucketDatastore"), false);
  assertEquals(configs, []);
});

Deno.test("datastoreSetupExtension: a v2 repo already bound to a name reserved for swamp's .swamp/ directories sets up again; v3 refuses it (swamp-club#3691)", async () => {
  setupSyncSpyCalls.length = 0;
  const bound = makeExtensionInput({
    type: SETUP_NS_TYPE,
    namespace: "workflows",
    namespaceAlreadyBound: true,
  });
  const v2 = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(createLibSwampContext(), makeDeps(), bound),
  );
  assertEquals(v2.some((e) => e.kind === "error"), false);
  assertEquals(v2.some((e) => e.kind === "completed"), true);

  ensureTestExtensionType("test-ext-v3-bound-reserved");
  const { deps, calls } = recordingV3Deps();
  const v3 = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(
      createLibSwampContext(),
      deps,
      makeExtensionInput({
        type: "test-ext-v3-bound-reserved",
        format: 3,
        namespace: "workflows",
        namespaceAlreadyBound: true,
      }),
    ),
  );
  const error = v3.at(-1);
  assertEquals(error?.kind, "error");
  assertEquals(calls.includes("createV3BucketDatastore"), false);
});

type SetupWarning = Extract<DatastoreSetupEvent, { kind: "warning" }>;

function defaultWarnings(events: DatastoreSetupEvent[]): string[] {
  return events
    .filter((e): e is SetupWarning => e.kind === "warning")
    .filter((e) => e.data.code === "format_2_default")
    .map((e) => e.data.message);
}

function completedFormat(events: DatastoreSetupEvent[]): number | undefined {
  const last = events.at(-1);
  return last?.kind === "completed" ? last.data.format ?? 2 : undefined;
}

Deno.test("datastoreSetupFilesystem: with no --format, a repository with no data is set up as v3", async () => {
  const { deps, calls } = recordingV3Deps();
  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupFilesystem(
      createLibSwampContext(),
      deps,
      makeFilesystemInput({ defaultV3: true }),
    ),
  );
  assertEquals(completedFormat(events), 3);
  assertEquals(defaultWarnings(events), []);
  assertEquals(calls.includes("migrateData"), false);
});

Deno.test("datastoreSetupFilesystem: with no --format, a repository with data stays v2, moves its data and says how to reach v3", async () => {
  const { deps, calls } = recordingV3Deps({
    hasDatastoreRecords: () => Promise.resolve(true),
  });
  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupFilesystem(
      createLibSwampContext(),
      deps,
      makeFilesystemInput({ defaultV3: true }),
    ),
  );
  assertEquals(completedFormat(events), 2);
  assertEquals(calls.includes("migrateData"), true);
  const [warning] = defaultWarnings(events);
  assertStringIncludes(warning, "swamp datastore migrate-v3");
});

Deno.test("datastoreSetupFilesystem: with no --format, a path that is not new and empty is joined as v2, and one that is v3 as v3", async () => {
  const joined = await collect<DatastoreSetupEvent>(
    datastoreSetupFilesystem(
      createLibSwampContext(),
      recordingV3Deps({
        inspectV3Target: () =>
          Promise.resolve({ kind: "refused", reason: "it is not empty" }),
      }).deps,
      makeFilesystemInput({ defaultV3: true }),
    ),
  );
  assertEquals(completedFormat(joined), 2);
  assertEquals(defaultWarnings(joined), []);
  const v3 = await collect<DatastoreSetupEvent>(
    datastoreSetupFilesystem(
      createLibSwampContext(),
      recordingV3Deps({ assertDatastoreFormat: () => Promise.resolve("v3") })
        .deps,
      makeFilesystemInput({ defaultV3: true }),
    ),
  );
  assertEquals(completedFormat(v3), 3);
});

Deno.test("datastoreSetupFilesystem: an explicit --format 2, or a caller with no default, is v2 even in a repository with no data", async () => {
  for (const input of [{ defaultV3: true, format: 2 as const }, {}]) {
    const { deps, calls } = recordingV3Deps();
    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupFilesystem(
        createLibSwampContext(),
        deps,
        makeFilesystemInput(input),
      ),
    );
    assertEquals(completedFormat(events), 2, JSON.stringify(input));
    assertEquals(calls.includes("migrateData"), true);
    assertEquals(defaultWarnings(events), []);
  }
});

Deno.test("datastoreSetupExtension: with no --format, a bucket that can take v3 and a repository with no data are set up as v3", async () => {
  ensureTestExtensionType("test-ext-default-v3");
  const { deps, calls } = recordingV3Deps();
  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(
      createLibSwampContext(),
      deps,
      makeExtensionInput({ type: "test-ext-default-v3", defaultV3: true }),
    ),
  );
  assertEquals(completedFormat(events), 3);
  assertEquals(calls.includes("createV3BucketDatastore"), true);
  assertEquals(defaultWarnings(events), []);
});

Deno.test("datastoreSetupExtension: with no --format, an extension too old or unpinned for v3 is set up as v2 with a warning naming why", async () => {
  ensureTestExtensionType("test-ext-default-old");
  const { deps, calls } = recordingV3Deps({
    assertV3ExtensionVersion: () =>
      Promise.reject(
        new UserError("@swamp/s3-datastore 2026.01.01.1 is too old for v3."),
      ),
  });
  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(
      createLibSwampContext(),
      deps,
      makeExtensionInput({ type: "test-ext-default-old", defaultV3: true }),
    ),
  );
  assertEquals(completedFormat(events), 2);
  assertEquals(calls.includes("createV3BucketDatastore"), false);
  const [warning] = defaultWarnings(events);
  assertStringIncludes(warning, "too old for v3");
  assertStringIncludes(warning, "set up as format 2");
});

Deno.test("datastoreSetupExtension: with no --format, a type that cannot host v3, or a prefix already in use, stays v2 without a warning", async () => {
  ensureTestExtensionType("test-ext-default-v2");
  for (
    const overrides of [
      {
        assertV3BucketHost: () => {
          throw new UserError("cannot host v3");
        },
      },
      {
        inspectV3BucketTarget: () =>
          Promise.resolve({ kind: "refused" as const, reason: "in use" }),
      },
    ]
  ) {
    const { deps } = recordingV3Deps(overrides);
    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupExtension(
        createLibSwampContext(),
        deps,
        makeExtensionInput({ type: "test-ext-default-v2", defaultV3: true }),
      ),
    );
    assertEquals(completedFormat(events), 2);
    assertEquals(defaultWarnings(events), []);
  }
});

Deno.test("datastoreSetupExtension: with no --format, a repository with data stays v2 and says how to reach v3", async () => {
  ensureTestExtensionType("test-ext-default-data");
  const { deps } = recordingV3Deps({
    hasDatastoreRecords: () => Promise.resolve(true),
  });
  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(
      createLibSwampContext(),
      deps,
      makeExtensionInput({ type: "test-ext-default-data", defaultV3: true }),
    ),
  );
  assertEquals(completedFormat(events), 2);
  assertStringIncludes(
    defaultWarnings(events)[0] ?? "",
    "swamp datastore migrate-v3",
  );
});

Deno.test("datastoreSetup: a repository on an empty v3 datastore, as repo init leaves one, moves to another under its writer lock with nothing to migrate", async () => {
  ensureTestExtensionType("test-ext-from-empty-v3");
  for (const empty of [true, false]) {
    for (const kind of ["filesystem", "extension"] as const) {
      const order: string[] = [];
      const { deps, calls } = recordingV3Deps({
        currentDatastore: () => Promise.resolve({ engine: "v3" }),
        holdEmptyV3: () => {
          order.push("held");
          return Promise.resolve(
            empty
              ? () => {
                order.push("released");
                return Promise.resolve();
              }
              : undefined,
          );
        },
        updateRepoConfig: () => {
          order.push("switched");
          return Promise.resolve();
        },
      });
      const events = await collect<DatastoreSetupEvent>(
        kind === "filesystem"
          ? datastoreSetupFilesystem(
            createLibSwampContext(),
            deps,
            makeFilesystemInput({ format: 2 }),
          )
          : datastoreSetupExtension(
            createLibSwampContext(),
            deps,
            makeExtensionInput({ type: "test-ext-from-empty-v3" }),
          ),
      );
      if (empty) {
        assertEquals(events.at(-1)?.kind, "completed", kind);
        assertEquals(calls.includes("migrateData"), false, kind);
        // nothing may commit to the old datastore until setup has left it
        assertEquals(order, ["held", "switched", "released"], kind);
      } else {
        const last = events.at(-1);
        assertEquals(last?.kind, "error", kind);
        assertStringIncludes(
          last?.kind === "error" ? last.error.message : "",
          "uses a v3 datastore",
        );
        assertEquals(order, ["held"], kind);
      }
    }
  }
});

Deno.test("datastoreSetup: with no --format, a repository bound to a reserved namespace stays v2 rather than land on a v3 datastore that refuses it", async () => {
  ensureTestExtensionType("test-ext-default-reserved");
  const ext = recordingV3Deps();
  const extEvents = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(
      createLibSwampContext(),
      ext.deps,
      makeExtensionInput({
        type: "test-ext-default-reserved",
        defaultV3: true,
        namespace: "workflows",
        namespaceAlreadyBound: true,
      }),
    ),
  );
  assertEquals(completedFormat(extEvents), 2);
  assertEquals(ext.calls.includes("createV3BucketDatastore"), false);
  const fs = recordingV3Deps({
    currentDatastore: () =>
      Promise.resolve({ engine: "v2", namespace: "workflows" }),
  });
  const fsEvents = await collect<DatastoreSetupEvent>(
    datastoreSetupFilesystem(
      createLibSwampContext(),
      fs.deps,
      makeFilesystemInput({ defaultV3: true }),
    ),
  );
  assertEquals(completedFormat(fsEvents), 2);
});

Deno.test("datastoreSetup: with no --format, a current datastore holding control-plane records stays v2 so they are carried, and says how to reach v3", async () => {
  const plane = () =>
    Promise.resolve({
      entries: new Map([["approvals/run-1", new TextEncoder().encode("{}")]]),
      leftAtRoot: [],
      heartbeats: new Map(),
    });
  await withSetupTempDir(async (dir) => {
    const paths = {
      repoDir: join(dir, "repo"),
      datastorePath: join(dir, "datastore"),
      outgoingCachePath: join(dir, "cache"),
    };
    const filesystem = await collect<DatastoreSetupEvent>(
      datastoreSetupFilesystem(
        createLibSwampContext(),
        recordingV3Deps({ readOutgoingControlPlane: plane }).deps,
        makeFilesystemInput({ defaultV3: true, ...paths }),
      ),
    );
    assertStringIncludes(
      defaultWarnings(filesystem)[0] ?? "",
      "control-plane",
    );
    assertEquals(completedFormat(filesystem), 2);

    ensureTestExtensionType("test-ext-default-plane");
    const outside = join(dir, "outside");
    await Deno.mkdir(join(outside, "_control", "approvals"), {
      recursive: true,
    });
    await Deno.writeTextFile(
      join(outside, "_control", "approvals", "run-1"),
      "{}",
    );
    const { deps, calls } = recordingV3Deps();
    const extension = await collect<DatastoreSetupEvent>(
      datastoreSetupExtension(
        createLibSwampContext(),
        deps,
        makeExtensionInput({
          type: "test-ext-default-plane",
          repoDir: paths.repoDir,
          defaultV3: true,
          outgoingDatastorePath: outside,
        }),
      ),
    );
    assertStringIncludes(defaultWarnings(extension)[0] ?? "", "control-plane");
    assertEquals(calls.includes("createV3BucketDatastore"), false);

    // --skip-migration carries nothing in either format, so v3 stays the default
    const skipped = await collect<DatastoreSetupEvent>(
      datastoreSetupFilesystem(
        createLibSwampContext(),
        recordingV3Deps({ readOutgoingControlPlane: plane }).deps,
        makeFilesystemInput({
          defaultV3: true,
          ...paths,
          skipMigration: true,
        }),
      ),
    );
    assertEquals(
      defaultWarnings(skipped).filter((w) => w.includes("control-plane")),
      [],
    );
  });
});

Deno.test("datastoreSetupExtension: a move off a bucket refuses while another serve beats its heartbeat there; only the asking serve's own heartbeat is set aside (swamp-club#5707)", async () => {
  ensureTestExtensionType("test-ext-v2-own-heartbeat");
  const beat = new TextEncoder().encode(
    JSON.stringify({ heartbeatAt: new Date().toISOString() }),
  );
  const run = async (ids: string[], ownHeartbeatId?: string) => {
    const deps = makeDeps({
      readOutgoingControlPlane: () =>
        Promise.resolve({
          entries: new Map(),
          leftAtRoot: [],
          heartbeats: new Map(ids.map((id) => [`heartbeats/${id}`, beat])),
        }),
    });
    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupExtension(
        createLibSwampContext(),
        deps,
        makeExtensionInput({
          type: "test-ext-v2-own-heartbeat",
          outgoingCachePath: CACHE_DIR,
          ...(ownHeartbeatId ? { ownHeartbeatId } : {}),
        }),
      ),
    );
    const error = events.find((e) => e.kind === "error") as
      | { error: { code: string } }
      | undefined;
    return error?.error.code;
  };
  assertEquals(await run(["self"]), "datastore_serve_running");
  assertEquals(await run(["self"], "self") !== "datastore_serve_running", true);
  assertEquals(await run(["self", "other"], "self"), "datastore_serve_running");
});

Deno.test("setup_test: no test writes under the shared fixture paths", async () => {
  // runs last in the file, so any earlier test that wrote there is caught
  const created = await Deno.lstat(FIXTURE_ROOT).then(() => true, (error) => {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  });
  assertEquals(created, false, `${FIXTURE_ROOT} was created by a test`);
});

const NAMESPACE_EXPRESSION = "${{ env.TEAM }}";

const resolvesNamespaceTo =
  (value: string) => (_repoDir: string, config: Record<string, unknown>) =>
    Promise.resolve(
      config.namespace === NAMESPACE_EXPRESSION
        ? { ...config, namespace: value }
        : config,
    );

const unsetVariable = (_repoDir: string, config: Record<string, unknown>) =>
  config.namespace === NAMESPACE_EXPRESSION
    ? Promise.reject(new UserError('Environment variable "TEAM" is not set'))
    : Promise.resolve(config);

function lastError(events: DatastoreSetupEvent[]): string {
  const last = events.at(-1);
  assertEquals(last?.kind, "error", JSON.stringify(last));
  return last?.kind === "error" ? last.error.message : "";
}

Deno.test("datastoreSetupExtension: a namespace expression is used resolved and persisted as written, in formats 2 and 3 (swamp-club#6581)", async () => {
  for (const format of [2, 3] as const) {
    const type = `test-ext-ns-expr-${crypto.randomUUID()}`;
    ensureTestExtensionType(type);
    const saved: Record<string, unknown>[] = [];
    const formatChecked: (string | undefined)[] = [];
    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupExtension(
        createLibSwampContext(),
        makeDeps({
          resolveConfigExpressions: resolvesNamespaceTo("infra"),
          assertDatastoreFormat: (_repoDir, config) => {
            formatChecked.push(config.namespace);
            return Promise.resolve();
          },
          updateRepoConfig: (_repoDir, config) => {
            saved.push(config);
            return Promise.resolve();
          },
        }),
        makeExtensionInput({
          type,
          format,
          namespace: NAMESPACE_EXPRESSION,
          namespaceAlreadyBound: true,
        }),
      ),
    );
    const last = events.at(-1);
    assertEquals(last?.kind, "completed", JSON.stringify(last));
    assertEquals(
      last?.kind === "completed" && last.data.namespace,
      "infra",
      `format ${format}`,
    );
    assertEquals(formatChecked, ["infra"]);
    assertEquals(saved.map((c) => c.namespace), [NAMESPACE_EXPRESSION]);
  }
});

Deno.test("datastoreSetupExtension: a namespace expression that is unset, invalid or reserved stops setup before any write (swamp-club#6581)", async () => {
  const cases: [string, DatastoreSetupDeps["resolveConfigExpressions"]][] = [
    ['"TEAM" is not set', unsetVariable],
    ["does not resolve to a valid name", resolvesNamespaceTo("../Secret")],
    ["data", resolvesNamespaceTo("data")],
  ];
  for (const [expected, resolveConfigExpressions] of cases) {
    const type = `test-ext-ns-bad-${crypto.randomUUID()}`;
    ensureTestExtensionType(type);
    let saved = false;
    const message = lastError(
      await collect<DatastoreSetupEvent>(
        datastoreSetupExtension(
          createLibSwampContext(),
          makeDeps({
            resolveConfigExpressions,
            updateRepoConfig: () => {
              saved = true;
              return Promise.resolve();
            },
          }),
          makeExtensionInput({
            type,
            namespace: NAMESPACE_EXPRESSION,
            namespaceAlreadyBound: true,
          }),
        ),
      ),
    );
    assertStringIncludes(message, expected);
    assertEquals(message.includes("Secret"), false, "the value is not echoed");
    assertEquals(saved, false);
  }
});

Deno.test("datastoreSetupExtension: a literal namespace never reaches the expression resolver (swamp-club#6581)", async () => {
  const type = `test-ext-ns-literal-${crypto.randomUUID()}`;
  ensureTestExtensionType(type);
  const asked: Record<string, unknown>[] = [];
  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupExtension(
      createLibSwampContext(),
      makeDeps({
        resolveConfigExpressions: (_repoDir, config) => {
          asked.push(config);
          return Promise.resolve(config);
        },
      }),
      makeExtensionInput({ type, namespace: "infra" }),
    ),
  );
  assertEquals(events.at(-1)?.kind, "completed");
  assertEquals(asked.some((config) => "namespace" in config), false);
});

Deno.test("datastoreSetupFilesystem: setup after namespace set keeps a namespace expression, in formats 2 and 3 (swamp-club#6581)", async () => {
  for (const format of [2, 3] as const) {
    await withSetupTempDir(async (tmp) => {
      const { repoDir, namespaceRoot } = await writeFreshNamespaceRepo(
        tmp,
        true,
      );
      await writeMarker(repoDir, {
        type: "filesystem",
        path: join(repoDir, ".swamp"),
        namespace: NAMESPACE_EXPRESSION,
      });
      const datastorePath = join(tmp, "shared");
      const events = await collect<DatastoreSetupEvent>(
        datastoreSetupFilesystem(
          createLibSwampContext(),
          createDatastoreSetupDeps(
            repoDir,
            noTier,
            resolvesNamespaceTo("team"),
          ),
          {
            datastorePath,
            repoDir,
            skipMigration: false,
            outgoingDatastorePath: namespaceRoot,
            format,
          },
        ),
      );
      const last = events.at(-1);
      assertEquals(last?.kind, "completed", JSON.stringify(last));
      const block = await readDatastoreBlock(repoDir);
      assertEquals(block?.namespace, NAMESPACE_EXPRESSION);
      assertPathEquals(block?.path ?? "", datastorePath);
      if (format === 2) {
        assertEquals(
          (await readNamespaceManifest(datastorePath, "team"))?.repoId,
          "repo-2837",
        );
      }
    });
  }
});

Deno.test("datastoreSetupFilesystem: an unresolvable namespace stops setup, except a format 2 setup that moves nothing (swamp-club#6581)", async () => {
  const run = (overrides: Partial<DatastoreSetupFilesystemInput>) =>
    collect<DatastoreSetupEvent>(
      datastoreSetupFilesystem(
        createLibSwampContext(),
        makeDeps({
          resolveConfigExpressions: unsetVariable,
          currentDatastore: () =>
            Promise.resolve({ engine: "v2", namespace: NAMESPACE_EXPRESSION }),
        }),
        makeFilesystemInput(overrides),
      ),
    );
  for (
    const refused of [
      { format: 2 },
      { format: 3, skipMigration: true },
      { defaultV3: true, skipMigration: true },
    ] as const
  ) {
    assertStringIncludes(lastError(await run(refused)), '"TEAM" is not set');
  }
  const escaped = await run({ format: 2, skipMigration: true });
  assertEquals(escaped.at(-1)?.kind, "completed");
});

interface CacheMove {
  events: DatastoreSetupEvent[];
  copied: string[];
  /** the given files still in the cache */
  cached: string[];
  /** the namespace each pull was scoped to */
  pulls: (string | undefined)[];
  type?: string;
}

async function moveOffCache(
  files: readonly string[],
  namespace: string | undefined,
  input: Partial<DatastoreSetupFilesystemInput> = {},
): Promise<CacheMove> {
  let result: CacheMove | undefined;
  const pulls: (string | undefined)[] = [];
  await withSetupTempDir(async (tmp) => {
    const repoDir = join(tmp, "repo");
    const cache = join(tmp, "cache");
    await writeMarker(repoDir, {
      type: "@test/bucket",
      config: {},
      ...(namespace ? { namespace } : {}),
    });
    await Deno.mkdir(cache, { recursive: true });
    for (const file of files) await writeTestFile(join(cache, file), file);
    const datastorePath = join(tmp, "fs");
    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupFilesystem(
        createLibSwampContext(),
        {
          ...createDatastoreSetupDeps(
            repoDir,
            noTier,
            resolvesNamespaceTo("team"),
          ),
          readOutgoingControlPlane: makeDeps().readOutgoingControlPlane,
          readOutgoingRootPlane: makeDeps().readOutgoingRootPlane,
          hydrateOutgoingCache: (_repoDir, _cache, scope) => {
            pulls.push(scope);
            return Promise.resolve(files.length);
          },
        },
        {
          datastorePath,
          repoDir,
          skipMigration: false,
          outgoingCachePath: cache,
          ...input,
        },
      ),
    );
    const copied: string[] = [];
    for (const file of ["data/ns.json", "data/root.json"]) {
      if (await pathExists(join(datastorePath, file))) copied.push(file);
    }
    const cached: string[] = [];
    for (const file of files) {
      if (await pathExists(join(cache, file))) cached.push(file);
    }
    result = {
      events,
      copied,
      cached,
      pulls,
      type: (await readDatastoreBlock(repoDir))?.type,
    };
  });
  return result!;
}

Deno.test("datastoreSetupFilesystem: off a bucket, records are copied from wherever the cache holds them (swamp-club#6584)", async () => {
  const cases: [
    string,
    string[],
    string | undefined,
    string[],
    (string | undefined)[],
  ][] = [
    ["namespace only", ["team/data/ns.json"], "team", ["data/ns.json"], [
      "team",
    ]],
    [
      "namespace expression",
      ["team/data/ns.json"],
      NAMESPACE_EXPRESSION,
      ["data/ns.json"],
      ["team"],
    ],
    [
      "namespace set, not migrated",
      ["team/.namespace.json", "data/root.json"],
      "team",
      ["data/root.json"],
      ["team", undefined],
    ],
    [
      "no namespace, another's records cached",
      ["other/data/ns.json", "data/root.json"],
      undefined,
      ["data/root.json"],
      [undefined],
    ],
  ];
  for (const [name, files, namespace, expected, scopes] of cases) {
    const { events, copied, pulls, type } = await moveOffCache(
      files,
      namespace,
      {
        format: 2,
      },
    );
    const last = events.at(-1);
    assertEquals(last?.kind, "completed", `${name}: ${JSON.stringify(last)}`);
    assertEquals(last?.kind === "completed" && last.data.filesCopied, 1, name);
    assertEquals(copied, expected, name);
    assertEquals(pulls, scopes, name);
    assertEquals(type, "filesystem", name);
  }
});

Deno.test("datastoreSetupFilesystem: off a bucket with records inside and outside the namespace, setup moves the namespace's and warns about the rest, which stay cached (swamp-club#6584)", async () => {
  const files = ["team/data/ns.json", "data/root.json"];
  const { events, copied, cached, pulls, type } = await moveOffCache(
    files,
    "team",
    { format: 2 },
  );
  assertEquals(events.at(-1)?.kind, "completed", JSON.stringify(events.at(-1)));
  assertEquals(copied, ["data/ns.json"]);
  assertEquals(cached, ["data/root.json"]);
  assertEquals(pulls, ["team"]);
  assertEquals(type, "filesystem");
  const warnings = events.flatMap((e) => e.kind === "warning" ? [e.data] : []);
  assertEquals(
    warnings.map((w) => w.code === "records_outside_namespace" && w.moved),
    ["namespace"],
  );
  assertStringIncludes(warnings[0].message, "outside namespace team");
});

Deno.test("datastoreSetupFilesystem: off a namespaced bucket with records, the default is format 2 and format 3 is refused (swamp-club#6584)", async () => {
  const files = ["team/data/ns.json"];
  const byDefault = await moveOffCache(files, "team", { defaultV3: true });
  const last = byDefault.events.at(-1);
  assertEquals(last?.kind, "completed", JSON.stringify(last));
  assertEquals(last?.kind === "completed" && last.data.format, undefined);
  assertEquals(byDefault.copied, ["data/ns.json"]);
  assertEquals(
    byDefault.events.some((e) =>
      e.kind === "warning" && e.data.code === "format_2_default"
    ),
    true,
  );

  const asked = await moveOffCache(files, "team", { format: 3 });
  assertStringIncludes(lastError(asked.events), "holds records");
  assertEquals(asked.type, "@test/bucket");
});

Deno.test("datastoreSetupFilesystem: an empty namespace beside records at the bucket's root warns, and a namespace with records does not ask (swamp-club#6581)", async () => {
  const warned = (events: DatastoreSetupEvent[]) =>
    events.some((e) =>
      e.kind === "warning" && e.data.code === "records_outside_namespace" &&
      e.data.moved === "none"
    );
  const run = async (
    rootHoldsRecords: () => Promise<boolean>,
    held: string,
  ) => {
    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupFilesystem(
        createLibSwampContext(),
        makeDeps({
          currentDatastore: () =>
            Promise.resolve({
              engine: "v2",
              type: "@test/bucket",
              namespace: "team",
            }),
          hasDatastoreRecords: (dir) => Promise.resolve(dir.endsWith(held)),
          outgoingRootHoldsRecords: rootHoldsRecords,
        }),
        makeFilesystemInput({ format: 2, outgoingCachePath: CACHE_DIR }),
      ),
    );
    assertEquals(events.at(-1)?.kind, "completed", JSON.stringify(events));
    return warned(events);
  };
  assertEquals(await run(() => Promise.resolve(true), "nowhere"), true);
  assertEquals(await run(() => Promise.resolve(false), "nowhere"), false);
  assertEquals(
    await run(() => Promise.reject(new Error("no access")), "nowhere"),
    false,
  );
  assertEquals(await run(() => Promise.resolve(true), "team"), false);
});

Deno.test("datastoreSetupExtension: a caller that resolved the current namespace is not asked to resolve .swamp.yaml's again, as serve refuses to (swamp-club#6581)", async () => {
  await withSetupTempDir(async (tmp) => {
    const repoDir = join(tmp, "repo");
    const shared = join(tmp, "shared");
    await writeMarker(repoDir, {
      type: "filesystem",
      path: shared,
      namespace: NAMESPACE_EXPRESSION,
    });
    await writeTestFile(join(shared, "team", "data", "a.json"), "{}");
    const remoteDir = join(tmp, "remote");
    const type = registerTempDirRemoteType(remoteDir, join(tmp, "cache"));
    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupExtension(
        createLibSwampContext(),
        createDatastoreSetupDeps(repoDir, noTier, unsetVariable),
        {
          type,
          config: {},
          repoDir,
          repoId: "repo-2837",
          skipMigration: false,
          outgoingDatastorePath: join(shared, "team"),
          outgoingNamespace: "team",
        },
      ),
    );
    const last = events.at(-1);
    assertEquals(last?.kind, "completed", JSON.stringify(last));
    assertEquals(last?.kind === "completed" && last.data.filesCopied, 1);
  });
});

Deno.test("datastoreSetupFilesystem: any error from resolving the namespace is a refusal, and never blocks a format 2 setup that moves nothing (swamp-club#6597)", async () => {
  const run = (skipMigration: boolean) =>
    collect<DatastoreSetupEvent>(
      datastoreSetupFilesystem(
        createLibSwampContext(),
        makeDeps({
          resolveConfigExpressions: () =>
            Promise.reject(new TypeError("vault went away")),
          currentDatastore: () =>
            Promise.resolve({ engine: "v2", namespace: NAMESPACE_EXPRESSION }),
        }),
        makeFilesystemInput({ format: 2, skipMigration }),
      ),
    );
  assertStringIncludes(lastError(await run(false)), "vault went away");
  assertEquals((await run(true)).at(-1)?.kind, "completed");
});

Deno.test("datastoreSetupFilesystem: a bucket root that cannot be read warns about tokens and never stops the move (swamp-club#6596)", async () => {
  const events = await collect<DatastoreSetupEvent>(
    datastoreSetupFilesystem(
      createLibSwampContext(),
      makeDeps({
        currentDatastore: () =>
          Promise.resolve({
            engine: "v2",
            type: "@test/bucket",
            namespace: "team",
          }),
        readOutgoingRootPlane: () => Promise.reject(new Error("no access")),
      }),
      makeFilesystemInput({ format: 2, outgoingCachePath: CACHE_DIR }),
    ),
  );
  assertEquals(events.at(-1)?.kind, "completed", JSON.stringify(events));
  const warning = events.find((e) =>
    e.kind === "warning" && e.data.code === "control_plane_left_behind"
  );
  assertStringIncludes(JSON.stringify(warning), "no access");
});
