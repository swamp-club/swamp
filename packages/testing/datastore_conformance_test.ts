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

import type {
  ControlPlaneEntry,
  ControlPlaneSnapshot,
  ControlPlaneSnapshotOptions,
  DatastoreSyncService,
  RemoteIndexEntry,
  RemoteIndexOptions,
} from "./datastore_types.ts";
import {
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { dirname, join, relative, SEPARATOR } from "@std/path";
import { Buffer } from "node:buffer";
import {
  assertDatastoreExportConformance,
  assertLockConformance,
  assertLockTimeoutConformance,
  assertSyncServiceConformance,
  assertSyncServiceRoundTripConformance,
  assertVerifierConformance,
  type SyncServiceRoundTripFactory,
  type SyncServiceRoundTripFixture,
  type SyncServiceRoundTripOptions,
} from "./datastore_conformance.ts";
import { createDatastoreTestContext } from "./datastore_test_context.ts";
import type {
  DatastoreSyncOptions,
  DistributedLock,
} from "./datastore_types.ts";
import {
  createInMemoryRemote,
  EXTENSION_2026_10_20_SEMANTICS,
  type InMemoryRemoteOptions,
  type InMemorySyncService,
  LEGACY_EXTENSION_SEMANTICS,
} from "./in_memory_remote.ts";

// --- assertDatastoreExportConformance ---

Deno.test("assertDatastoreExportConformance: passes for valid export", () => {
  const { provider } = createDatastoreTestContext();
  const validExport = {
    type: "@test/my-datastore",
    name: "Test Datastore",
    description: "A test datastore provider",
    configSchema: {
      safeParse: (v: unknown) => {
        const obj = v as Record<string, unknown>;
        return { success: typeof obj?.bucket === "string" };
      },
    },
    createProvider: (_config: Record<string, unknown>) => provider,
  };

  assertDatastoreExportConformance(validExport, {
    validConfigs: [{ bucket: "my-bucket" }],
    invalidConfigs: [{}],
  });
});

Deno.test("assertDatastoreExportConformance: fails for bad type pattern", () => {
  const { provider } = createDatastoreTestContext();
  const badExport = {
    type: "INVALID",
    name: "Test",
    description: "Test",
    configSchema: { safeParse: () => ({ success: true }) },
    createProvider: () => provider,
  };

  assertThrows(
    () =>
      assertDatastoreExportConformance(
        badExport as Parameters<typeof assertDatastoreExportConformance>[0],
        { validConfigs: [{}] },
      ),
    Error,
    "must match pattern",
  );
});

// --- assertLockConformance ---

Deno.test("assertLockConformance: passes for conforming in-memory lock", async () => {
  const { provider } = createDatastoreTestContext();
  const lock = provider.createLock("/test/path");
  await assertLockConformance(lock);
});

// --- assertLockTimeoutConformance ---

/**
 * Minimal contended lock: locks created by one factory share a single slot,
 * and acquire() gives up after maxWaitMs with the given rejection.
 */
function contendedLockFactory(
  reject: (lockKey: string, waitedMs: number) => unknown,
): (options: { maxWaitMs: number }) => DistributedLock {
  let held = false;
  return ({ maxWaitMs }) => ({
    acquire: async () => {
      const start = Date.now();
      while (held) {
        if (Date.now() - start >= maxWaitMs) {
          throw reject("t/.lock", Date.now() - start);
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      held = true;
    },
    release: () => {
      held = false;
      return Promise.resolve();
    },
    withLock: (fn) => fn(),
    inspect: () => Promise.resolve(null),
    forceRelease: () => Promise.resolve(false),
  });
}

Deno.test("assertLockTimeoutConformance: passes for an uppercase LOCK_TIMEOUT error", async () => {
  await assertLockTimeoutConformance(
    contendedLockFactory((lockKey, waitedMs) =>
      Object.assign(new Error("timed out"), {
        code: "LOCK_TIMEOUT",
        lockKey,
        waitedMs,
      })
    ),
  );
});

Deno.test("assertLockTimeoutConformance: fails for a plain Error", async () => {
  await assertRejects(
    () =>
      assertLockTimeoutConformance(
        contendedLockFactory(() => new Error("timed out")),
      ),
    Error,
    "code lock_timeout",
  );
});

// --- assertVerifierConformance ---

Deno.test("assertVerifierConformance: passes for conforming verifier", async () => {
  const { provider } = createDatastoreTestContext();
  const verifier = provider.createVerifier();
  await assertVerifierConformance(verifier);
});

Deno.test("assertVerifierConformance: passes for unhealthy verifier", async () => {
  const { provider } = createDatastoreTestContext({
    healthResult: { healthy: false, message: "Unreachable" },
  });
  const verifier = provider.createVerifier();
  await assertVerifierConformance(verifier);
});

// --- assertSyncServiceConformance ---

Deno.test("assertSyncServiceConformance: passes for basic sync service", async () => {
  const { provider } = createDatastoreTestContext({ withSyncService: true });
  const syncService = provider.createSyncService!("/repo", "/cache");
  await assertSyncServiceConformance(syncService);
});

Deno.test("assertSyncServiceConformance: passes for sync service with capabilities", async () => {
  const syncService = {
    pullChanged: () => Promise.resolve(0),
    pushChanged: () => Promise.resolve(0),
    markDirty: () => Promise.resolve(),
    capabilities: () => ({ scopedSync: true }),
  };
  await assertSyncServiceConformance(syncService, { expectScopedSync: true });
});

Deno.test("assertSyncServiceConformance: passes without capabilities method", async () => {
  const syncService = {
    pullChanged: () => Promise.resolve(0),
    pushChanged: () => Promise.resolve(0),
    markDirty: () => Promise.resolve(),
  };
  await assertSyncServiceConformance(syncService);
});

// --- assertSyncServiceRoundTripConformance ---

async function removeTempDir(dir: string): Promise<void> {
  if (Deno.build.os === "windows") {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  } else {
    await Deno.remove(dir, { recursive: true });
  }
}

/** A round-trip fixture whose services are in-memory remote connections. */
interface InMemoryRoundTripFixture extends SyncServiceRoundTripFixture {
  first: { service: InMemorySyncService; cacheDir: string };
  second: { service: InMemorySyncService; cacheDir: string };
}

/**
 * Two instances of one fresh in-memory remote, per case. `breakFixture`
 * lets a test swap in a deliberately broken service.
 */
function inMemoryRemoteFactory(
  remoteOptions?: InMemoryRemoteOptions,
  withFailureHook = true,
  breakFixture?: (
    fixture: InMemoryRoundTripFixture,
  ) => SyncServiceRoundTripFixture,
): SyncServiceRoundTripFactory {
  return async () => {
    const dir = await Deno.makeTempDir({ prefix: "swamp-round-trip-" });
    const firstCache = join(dir, "first");
    const secondCache = join(dir, "second");
    await Deno.mkdir(firstCache);
    await Deno.mkdir(secondCache);
    const remote = createInMemoryRemote({
      controlPlane: true,
      ...remoteOptions,
    });
    const fixture: InMemoryRoundTripFixture = {
      first: {
        service: remote.connect(firstCache, { instance: "first" }),
        cacheDir: firstCache,
      },
      second: {
        service: remote.connect(secondCache, { instance: "second" }),
        cacheDir: secondCache,
      },
      failNextPush: withFailureHook
        ? () => remote.failNext("push", undefined, { instance: "first" })
        : undefined,
      failNextFetch: withFailureHook
        ? () => remote.failNext("fetch", undefined, { instance: "second" })
        : undefined,
      namespace: "conformance-ns",
      remoteWrites: () => remote.writeCount(),
      removeRemoteObject: (objectKey) => remote.removeObject(objectKey),
      putRootKeyObject: (namespace, relPath, bytes) =>
        remote.putRootKeyObject(namespace, relPath, bytes),
      md5: "content-digest",
      replaceRemoteObject: (objectKey, bytes) =>
        remote.storeObject(objectKey, bytes),
      reconnectSecond: () =>
        remote.connect(secondCache, { instance: "second" }),
      putControlPlaneObject: (namespace, key, bytes) =>
        remote.seedControlPlane(key, bytes, { namespace }),
      putFormatMarker: (bytes) =>
        remote.seedControlPlane("datastore-format", bytes),
      cleanup: () => removeTempDir(dir),
    };
    return breakFixture ? breakFixture(fixture) : fixture;
  };
}

function MIGRATION_READ_CASE_NAMES(namespaced: boolean): string[] {
  const suffix = namespaced ? "-namespaced" : "";
  return [
    "read-only-methods-make-no-writes",
    "remote-index-matches-push",
    "remote-index-reports-missing-object",
    "local-sync-state-dirty",
    "local-sync-state-file-record",
    "local-sync-state-writes-nothing",
    "internal-paths",
    "remote-index-version-changes",
    "remote-index-reads-the-listing",
    "local-sync-state-persists",
  ].map((name) => `${name}${suffix}`);
}

/** The control-plane read and index-version cases. */
const CONTROL_PLANE_CASE_NAMES = [
  "control-plane-read-scopes",
  "control-plane-read-never-binds",
  "control-plane-read-makes-no-writes",
  "control-plane-read-skips",
  "control-plane-versions-move",
  "control-plane-candidates-not-merged",
  "index-versions-move",
];

/** One migration-nonce case per read method. */
const MIGRATION_NONCE_CASE_NAMES = [
  "migration-nonce-remote-index",
  "migration-nonce-control-plane",
  "migration-nonce-fetch",
];

/** The remote-index cases run again on a monolith index. */
const MONOLITH = [
  "remote-index-matches-push-monolith",
  "remote-index-reports-missing-object-monolith",
  "control-plane-candidates-not-merged-monolith",
];

/** Gives the in-memory remote's monolith index to the monolith cases. */
const WITH_MONOLITH = {
  monolithFactory: inMemoryRemoteFactory({ monolithIndex: true }),
};

const PATH_SCOPED_PUSH_CASES = [
  "path-scoped-push",
  "path-scoped-push-unmarked",
  "path-scoped-push-under-bulk",
  "path-scoped-push-keeps-pull",
  "path-scoped-push-failed-keeps-marks",
];

const ALL_ROUND_TRIP_CASES = [
  "round-trip",
  "push-deletes",
  "pull-deletes",
  "bulk-mark",
  "failed-push-retry",
  "two-phase",
  "pull-nothing-new",
  "forward-slash-paths",
  "fetch-content",
  "fetch-content-error",
  "fetch-content-namespace",
  "mark-between-prepare-and-commit",
  "remark-between-prepare-and-commit",
  "bulk-between-prepare-and-commit",
  "push-keeps-a-mark-made-while-it-runs",
  "vanish-during-walk",
  "clear-dirty",
  "repair-unpushed",
  "repair-unpushed-keeps-pending",
  "repair-unpushed-keeps-fingerprint",
  "repair-unpushed-classifies",
  "repair-unpushed-peer-deleted",
  "repair-unpushed-already-present",
  ...PATH_SCOPED_PUSH_CASES,
  "scoped-pull-confined",
  ...MIGRATION_READ_CASE_NAMES(false),
  ...MIGRATION_READ_CASE_NAMES(true),
  "remote-index-object-keys-namespaced",
  ...CONTROL_PLANE_CASE_NAMES,
  ...MIGRATION_NONCE_CASE_NAMES,
  ...MONOLITH,
];

/** A remote that honors pushes of named paths. */
const PATH_SCOPED = { twoPhaseSync: true, pathScopedPush: true } as const;

/** Skipped for a service that does not declare the capability each needs. */
const UNDECLARED = [...PATH_SCOPED_PUSH_CASES, "scoped-pull-confined"];

/** Capabilities and semantics of a remote whose scoped pulls are confined. */
const CONFINED = {
  capabilities: {
    twoPhaseSync: true,
    scopedSync: true,
    scopedPullConfined: true,
    pathScopedPush: true,
  },
  semantics: { confinesScopedPulls: true },
} as const;

/** Cases that skip on this OS whatever the fixture. */
const OS_SKIPPED = Deno.build.os === "windows" ? ["vanish-during-walk"] : [];

Deno.test("assertSyncServiceRoundTripConformance: the default in-memory remote passes and skips only pull-deletes", async () => {
  const result = await assertSyncServiceRoundTripConformance(
    inMemoryRemoteFactory(),
    WITH_MONOLITH,
  );
  // Known gap: like the S3 and GCS datastores, the remote does not pass
  // pull-deletes, so it is skipped by default.
  assertEquals(result.skipped.map((s) => s.name), [
    "pull-deletes",
    ...OS_SKIPPED,
    ...UNDECLARED,
  ]);
  assertEquals(
    result.passed,
    ALL_ROUND_TRIP_CASES.filter((name) =>
      name !== "pull-deletes" && !OS_SKIPPED.includes(name) &&
      !UNDECLARED.includes(name)
    ),
  );
});

Deno.test("assertSyncServiceRoundTripConformance: skips failed-push-retry without a failure hook", async () => {
  const result = await assertSyncServiceRoundTripConformance(
    inMemoryRemoteFactory(undefined, false),
  );
  assertEquals(result.skipped.map((s) => s.name), [
    "pull-deletes",
    "failed-push-retry",
    "fetch-content-error",
    ...OS_SKIPPED,
    ...UNDECLARED,
    ...MONOLITH,
  ]);
});

Deno.test("assertSyncServiceRoundTripConformance: a remote whose pulls delete and stay confined passes every case", async () => {
  const result = await assertSyncServiceRoundTripConformance(
    inMemoryRemoteFactory({
      capabilities: CONFINED.capabilities,
      semantics: { pullDeletes: true, ...CONFINED.semantics },
    }),
    { expectPullDeletes: true, ...WITH_MONOLITH },
  );
  assertEquals(result.skipped.map((s) => s.name), OS_SKIPPED);
  assertEquals(
    result.passed,
    ALL_ROUND_TRIP_CASES.filter((name) => !OS_SKIPPED.includes(name)),
  );
});

Deno.test("assertSyncServiceRoundTripConformance: skips every fetch-content case for a service without fetchContent", async () => {
  const result = await assertSyncServiceRoundTripConformance(
    inMemoryRemoteFactory(undefined, true, (fixture) => {
      const { fetchContent: _fetchContent, ...service } =
        fixture.second.service;
      return withSecond(fixture, service);
    }),
  );
  const reason = "second.service has no fetchContent";
  assertEquals(result.skipped.slice(1, 4), [
    { name: "fetch-content", reason },
    { name: "fetch-content-error", reason },
    { name: "fetch-content-namespace", reason },
  ]);
  assertEquals(result.skipped[0].name, "pull-deletes");
});

Deno.test("assertSyncServiceRoundTripConformance: skips every repair-unpushed case for a service without repairUnpushedFiles", async () => {
  const result = await assertSyncServiceRoundTripConformance(
    inMemoryRemoteFactory(undefined, true, (fixture) => {
      const { repairUnpushedFiles: _repair, ...service } =
        fixture.first.service;
      return withFirst(fixture, service);
    }),
  );
  const reason = "first.service has no repairUnpushedFiles";
  assertEquals(
    result.skipped.filter((s) => s.name.startsWith("repair-unpushed")),
    [
      { name: "repair-unpushed", reason },
      { name: "repair-unpushed-keeps-pending", reason },
      { name: "repair-unpushed-keeps-fingerprint", reason },
      { name: "repair-unpushed-classifies", reason },
      { name: "repair-unpushed-peer-deleted", reason },
      { name: "repair-unpushed-already-present", reason },
    ],
  );
});

Deno.test("assertSyncServiceRoundTripConformance: a fetchContent that returns a Buffer passes every fetch-content case", async () => {
  const result = await assertSyncServiceRoundTripConformance(
    inMemoryRemoteFactory(undefined, true, (fixture) => {
      const { service } = fixture.second;
      return withSecond(fixture, {
        ...service,
        fetchContent: async (relPath, options) => {
          const bytes = await service.fetchContent!(relPath, options);
          return bytes && Buffer.from(bytes);
        },
      });
    }),
  );
  assertEquals(result.skipped.map((s) => s.name), [
    "pull-deletes",
    ...OS_SKIPPED,
    ...UNDECLARED,
    ...MONOLITH,
  ]);
  assertEquals(result.passed.includes("fetch-content"), true);
  assertEquals(result.passed.includes("fetch-content-error"), true);
  assertEquals(result.passed.includes("fetch-content-namespace"), true);
});

Deno.test("assertSyncServiceRoundTripConformance: skips fetch-content-namespace for a fixture that names no namespace", async () => {
  const result = await assertSyncServiceRoundTripConformance(
    inMemoryRemoteFactory(undefined, true, (fixture) => ({
      ...fixture,
      namespace: undefined,
    })),
  );
  assertEquals(result.skipped.map((s) => s.name), [
    "pull-deletes",
    "fetch-content-namespace",
    ...OS_SKIPPED,
    ...UNDECLARED,
    ...MIGRATION_READ_CASE_NAMES(true),
    "remote-index-object-keys-namespaced",
    ...CONTROL_PLANE_CASE_NAMES.filter((name) =>
      name !== "index-versions-move"
    ),
    ...MONOLITH,
  ]);
  assertEquals(result.passed.includes("fetch-content"), true);
});

Deno.test("assertSyncServiceRoundTripConformance: pins that pulls never delete local files with extensions 2026.09.24.1 and earlier", async () => {
  // Known gap: these S3/GCS releases keep files the remote deleted. When the
  // legacy semantics change, this test fails on purpose.
  await assertRejects(
    () =>
      assertSyncServiceRoundTripConformance(
        inMemoryRemoteFactory({ semantics: LEGACY_EXTENSION_SEMANTICS }),
        { expectPullDeletes: true },
      ),
    Error,
    'case "pull-deletes" failed',
  );
});

Deno.test("assertSyncServiceRoundTripConformance: pins that the default remote fails pull-deletes, as extensions from 2026.10.06.1 do", async () => {
  // Known gap: these releases remove a file a peer deleted only while
  // another committed file is in scope, and a pull leaves removals out of
  // its count. The case deletes the only file, so nothing is removed.
  await assertRejects(
    () =>
      assertSyncServiceRoundTripConformance(inMemoryRemoteFactory(), {
        expectPullDeletes: true,
      }),
    Error,
    'case "pull-deletes" failed',
  );
});

Deno.test("assertSyncServiceRoundTripConformance: rejects a stub service that never uploads", async () => {
  const factory: SyncServiceRoundTripFactory = async () => {
    const dir = await Deno.makeTempDir({ prefix: "swamp-round-trip-" });
    const stub = () => ({
      pullChanged: () => Promise.resolve(0),
      // Claims an upload but sends nothing.
      pushChanged: () => Promise.resolve(1),
      markDirty: () => Promise.resolve(),
    });
    const firstCache = join(dir, "first");
    const secondCache = join(dir, "second");
    await Deno.mkdir(firstCache);
    await Deno.mkdir(secondCache);
    return {
      first: { service: stub(), cacheDir: firstCache },
      second: { service: stub(), cacheDir: secondCache },
      cleanup: () => removeTempDir(dir),
    };
  };
  await assertRejects(
    () => assertSyncServiceRoundTripConformance(factory),
    Error,
    'case "round-trip" failed',
  );
});

Deno.test("assertSyncServiceRoundTripConformance: a factory rejection names the case", async () => {
  const factory: SyncServiceRoundTripFactory = () =>
    Promise.reject(new Error("backend unavailable"));
  await assertRejects(
    () => assertSyncServiceRoundTripConformance(factory),
    Error,
    'sync round-trip case "round-trip" failed: backend unavailable',
  );
});

Deno.test("assertSyncServiceRoundTripConformance: rejects two instances on one cache directory", async () => {
  let cleanups = 0;
  const factory: SyncServiceRoundTripFactory = async () => {
    const fixture = await inMemoryRemoteFactory()();
    return {
      ...fixture,
      second: {
        ...fixture.second,
        // Same directory, spelled differently.
        cacheDir: join(fixture.first.cacheDir, "..", "first"),
      },
      cleanup: async () => {
        cleanups++;
        await fixture.cleanup();
      },
    };
  };
  await assertRejects(
    () => assertSyncServiceRoundTripConformance(factory),
    Error,
    "first.cacheDir and second.cacheDir must be different directories",
  );
  assertEquals(cleanups, 1);
});

Deno.test("assertSyncServiceRoundTripConformance: a cleanup error does not mask a case failure", async () => {
  const factory: SyncServiceRoundTripFactory = async () => {
    const dir = await Deno.makeTempDir({ prefix: "swamp-round-trip-" });
    const stub = () => ({
      pullChanged: () => Promise.resolve(0),
      // Claims an upload but sends nothing.
      pushChanged: () => Promise.resolve(1),
      markDirty: () => Promise.resolve(),
    });
    const firstCache = join(dir, "first");
    const secondCache = join(dir, "second");
    await Deno.mkdir(firstCache);
    await Deno.mkdir(secondCache);
    return {
      first: { service: stub(), cacheDir: firstCache },
      second: { service: stub(), cacheDir: secondCache },
      cleanup: async () => {
        await removeTempDir(dir);
        throw new Error("cleanup exploded");
      },
    };
  };
  const error = await assertRejects(
    () => assertSyncServiceRoundTripConformance(factory),
    Error,
    'sync round-trip case "round-trip" failed',
  );
  assertStringIncludes(error.message, "cleanup also failed: cleanup exploded");
});

Deno.test("assertSyncServiceRoundTripConformance: a cleanup error after a passing case names the case", async () => {
  const inner = inMemoryRemoteFactory();
  const cleanupError = new Error("cleanup exploded");
  const factory: SyncServiceRoundTripFactory = async () => {
    const fixture = await inner();
    return {
      ...fixture,
      cleanup: async () => {
        await fixture.cleanup();
        throw cleanupError;
      },
    };
  };
  const error = await assertRejects(
    () => assertSyncServiceRoundTripConformance(factory),
    Error,
    'sync round-trip case "round-trip" failed: cleanup failed: cleanup exploded',
  );
  assertStrictEquals(error.cause, cleanupError);
});

Deno.test({
  name:
    "assertSyncServiceRoundTripConformance: rejects a second cacheDir that is a symlink to the first",
  // Windows hosts without Developer Mode cannot create symlinks, and
  // Windows is not fully supported yet.
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const factory: SyncServiceRoundTripFactory = async () => {
      const fixture = await inMemoryRemoteFactory()();
      const link = join(fixture.first.cacheDir, "..", "second-link");
      await Deno.symlink(fixture.first.cacheDir, link, { type: "dir" });
      return {
        ...fixture,
        second: { ...fixture.second, cacheDir: link },
      };
    };
    await assertRejects(
      () => assertSyncServiceRoundTripConformance(factory),
      Error,
      "first.cacheDir and second.cacheDir must be different directories",
    );
  },
});

// --- assertSyncServiceRoundTripConformance: every case can fail ---

/** Every file in `dir`, as forward-slash paths relative to it. */
async function listFiles(dir: string): Promise<string[]> {
  const found: string[] = [];
  const visit = async (path: string): Promise<void> => {
    for await (const entry of Deno.readDir(path)) {
      const child = join(path, entry.name);
      if (entry.isDirectory) await visit(child);
      else if (entry.isFile) {
        found.push(relative(dir, child).split(SEPARATOR).join("/"));
      }
    }
  };
  await visit(dir);
  return found;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

function withFirst(
  fixture: InMemoryRoundTripFixture,
  service: SyncServiceRoundTripFixture["first"]["service"],
): SyncServiceRoundTripFixture {
  return { ...fixture, first: { ...fixture.first, service } };
}

function withSecond(
  fixture: InMemoryRoundTripFixture,
  service: SyncServiceRoundTripFixture["second"]["service"],
): SyncServiceRoundTripFixture {
  return { ...fixture, second: { ...fixture.second, service } };
}

interface BrokenImplementation {
  /** The case the break targets; every earlier case must still pass. */
  caseName: string;
  /** What the broken service gets wrong. */
  bug: string;
  remoteOptions?: InMemoryRemoteOptions;
  options?: SyncServiceRoundTripOptions;
  /** Whether the case skips on this OS, so the break cannot show. */
  ignore?: boolean;
  breakFixture: (
    fixture: InMemoryRoundTripFixture,
  ) => SyncServiceRoundTripFixture;
}

const BROKEN_IMPLEMENTATIONS: BrokenImplementation[] = [
  {
    caseName: "round-trip",
    bug: "push claims an upload but sends nothing",
    breakFixture: (fixture) =>
      withFirst(fixture, {
        ...fixture.first.service,
        pushChanged: () => Promise.resolve(1),
      }),
  },
  {
    caseName: "push-deletes",
    bug: "push drops marks of paths that are gone on disk",
    breakFixture: (fixture) => {
      const { service, cacheDir } = fixture.first;
      const marked = new Set<string>();
      return withFirst(fixture, {
        ...service,
        markDirty: async (options) => {
          if (options?.relPath) marked.add(options.relPath);
          else await service.markDirty(options);
        },
        pushChanged: async (options) => {
          for (const relPath of marked) {
            if (await fileExists(join(cacheDir, ...relPath.split("/")))) {
              await service.markDirty({ relPath });
            }
          }
          marked.clear();
          return await service.pushChanged(options);
        },
      });
    },
  },
  {
    caseName: "pull-deletes",
    bug: "pull restores local files the remote deleted",
    remoteOptions: { semantics: { pullDeletes: true } },
    options: { expectPullDeletes: true },
    breakFixture: (fixture) => {
      const { service, cacheDir } = fixture.second;
      return withSecond(fixture, {
        ...service,
        pullChanged: async (options) => {
          const before = new Map<string, Uint8Array>();
          for (const rel of await listFiles(cacheDir)) {
            const path = join(cacheDir, ...rel.split("/"));
            before.set(path, await Deno.readFile(path));
          }
          const changed = await service.pullChanged(options);
          for (const [path, bytes] of before) {
            if (!(await fileExists(path))) await Deno.writeFile(path, bytes);
          }
          return changed;
        },
      });
    },
  },
  {
    caseName: "bulk-mark",
    bug: "a bare markDirty() is ignored",
    breakFixture: (fixture) => {
      const { service } = fixture.first;
      return withFirst(fixture, {
        ...service,
        markDirty: (options) =>
          options?.relPath ? service.markDirty(options) : Promise.resolve(),
      });
    },
  },
  {
    caseName: "failed-push-retry",
    bug: "a failed push clears dirty state before it rejects",
    breakFixture: (fixture) => {
      const { service } = fixture.first;
      let failNext = false;
      return {
        ...withFirst(fixture, {
          ...service,
          pushChanged: async (options) => {
            const changed = await service.pushChanged(options);
            if (failNext) {
              failNext = false;
              throw new Error("injected transport failure");
            }
            return changed;
          },
        }),
        failNextPush: () => {
          failNext = true;
        },
      };
    },
  },
  {
    caseName: "two-phase",
    bug: "preparePush publishes at once",
    breakFixture: (fixture) => {
      const { service } = fixture.first;
      return withFirst(fixture, {
        ...service,
        preparePush: async (options?: DatastoreSyncOptions) => {
          await service.pushChanged(options);
          return await service.preparePush(options);
        },
      } as InMemorySyncService);
    },
  },
  {
    caseName: "pull-nothing-new",
    bug: "pull rewrites every local file",
    breakFixture: (fixture) => {
      const { service, cacheDir } = fixture.second;
      return withSecond(fixture, {
        ...service,
        pullChanged: async (options) => {
          const changed = await service.pullChanged(options);
          for (const rel of await listFiles(cacheDir)) {
            const path = join(cacheDir, ...rel.split("/"));
            await Deno.writeFile(path, await Deno.readFile(path));
          }
          return changed;
        },
      });
    },
  },
  {
    caseName: "forward-slash-paths",
    // Earlier cases nest at most five segments deep.
    bug: "pull flattens paths nested deeper than five segments",
    breakFixture: (fixture) => {
      const { service, cacheDir } = fixture.second;
      return withSecond(fixture, {
        ...service,
        pullChanged: async (options) => {
          const changed = await service.pullChanged(options);
          for (const rel of await listFiles(cacheDir)) {
            if (rel.split("/").length <= 5) continue;
            await Deno.rename(
              join(cacheDir, ...rel.split("/")),
              join(cacheDir, rel.replaceAll("/", "_")),
            );
          }
          return changed;
        },
      });
    },
  },
  {
    caseName: "fetch-content",
    bug: "fetchContent writes the fetched file into the cache",
    breakFixture: (fixture) => {
      const { service, cacheDir } = fixture.second;
      return withSecond(fixture, {
        ...service,
        fetchContent: async (relPath, options) => {
          const bytes = await service.fetchContent!(relPath, options);
          if (bytes) {
            const path = join(cacheDir, ...relPath.split("/"));
            await Deno.mkdir(dirname(path), { recursive: true });
            await Deno.writeFile(path, bytes);
          }
          return bytes;
        },
      });
    },
  },
  {
    caseName: "fetch-content-error",
    bug: "fetchContent answers null when the remote cannot be read",
    breakFixture: (fixture) => {
      const { service } = fixture.second;
      return withSecond(fixture, {
        ...service,
        fetchContent: async (relPath, options) => {
          try {
            return await service.fetchContent!(relPath, options);
          } catch (error) {
            // A refused path still rejects, so the earlier case passes.
            if (String(error).includes("Path traversal")) throw error;
            return null;
          }
        },
      });
    },
  },
  {
    caseName: "fetch-content-namespace",
    bug: "fetchContent adds the namespace a second time",
    breakFixture: (fixture) => {
      const { service } = fixture.second;
      return withSecond(fixture, {
        ...service,
        fetchContent: (relPath, options) =>
          service.fetchContent!(
            options?.namespace ? `${options.namespace}/${relPath}` : relPath,
            options,
          ),
      });
    },
  },
  {
    caseName: "mark-between-prepare-and-commit",
    bug:
      "commit clears marks made after preparePush, as extensions through 2026.10.20.2 do",
    remoteOptions: { semantics: EXTENSION_2026_10_20_SEMANTICS },
    breakFixture: (fixture) => fixture,
  },
  {
    caseName: "remark-between-prepare-and-commit",
    bug:
      "a mark of a path already marked is dropped, so commit clears the path by name",
    breakFixture: (fixture) => {
      const { service } = fixture.first;
      const marked = new Set<string>();
      return withFirst(fixture, {
        ...service,
        markDirty: async (options) => {
          const relPath = options?.relPath;
          if (relPath !== undefined) {
            if (marked.has(relPath)) return;
            marked.add(relPath);
          }
          await service.markDirty(options);
        },
        pushChanged: async (options) => {
          const changed = await service.pushChanged(options);
          marked.clear();
          return changed;
        },
        commitPush: async (manifest, options) => {
          const changed = await service.commitPush(manifest, options);
          marked.clear();
          return changed;
        },
      } as InMemorySyncService);
    },
  },
  {
    caseName: "bulk-between-prepare-and-commit",
    bug: "commit clears a bare mark made after preparePush",
    breakFixture: (fixture) => {
      const { service } = fixture.first;
      let preparing = false;
      return withFirst(fixture, {
        ...service,
        markDirty: (options) =>
          preparing && !options?.relPath
            ? Promise.resolve()
            : service.markDirty(options),
        preparePush: async (options?: DatastoreSyncOptions) => {
          const manifest = await service.preparePush(options);
          preparing = true;
          return manifest;
        },
        commitPush: async (manifest, options) => {
          preparing = false;
          return await service.commitPush(manifest, options);
        },
      } as InMemorySyncService);
    },
  },
  {
    caseName: "push-keeps-a-mark-made-while-it-runs",
    bug: "a mark made while a push runs is cleared with the push's own entries",
    breakFixture: (fixture) => {
      const { service } = fixture.first;
      let pushing = 0;
      return withFirst(fixture, {
        ...service,
        markDirty: async (options) => {
          if (pushing === 0) await service.markDirty(options);
        },
        pushChanged: async (options) => {
          pushing++;
          try {
            // the walk is slow enough that the caller's next marks land in it
            await new Promise((resolve) => setTimeout(resolve, 5));
            return await service.pushChanged(options);
          } finally {
            pushing--;
          }
        },
      });
    },
  },
  {
    caseName: "vanish-during-walk",
    bug:
      "an entry that vanishes mid-walk deletes its marked directory, as extensions through 2026.10.20.2 do",
    remoteOptions: { semantics: { vanishedEntryDeletesDir: true } },
    ignore: Deno.build.os === "windows",
    breakFixture: (fixture) => fixture,
  },
  {
    caseName: "clear-dirty",
    bug: "clearDirty drops no mark",
    breakFixture: (fixture) =>
      withFirst(fixture, {
        ...fixture.first.service,
        clearDirty: () => Promise.resolve(),
      }),
  },
  {
    caseName: "repair-unpushed",
    bug: "repairUnpushedFiles never uploads",
    breakFixture: (fixture) => {
      const { service } = fixture.first;
      return withFirst(fixture, {
        ...service,
        repairUnpushedFiles: (options) =>
          service.repairUnpushedFiles!({ ...options, dryRun: true }),
      });
    },
  },
  {
    caseName: "repair-unpushed-keeps-pending",
    bug:
      "repairUnpushedFiles uploads through a helper that marks the cache dirty",
    breakFixture: (fixture) => {
      const { service } = fixture.first;
      return withFirst(fixture, {
        ...service,
        // Caught because a bulk mark makes the next push a walk that
        // deletes nothing (the fake's default bulkDisablesDeletes), so the
        // recorded delete never reaches the remote.
        repairUnpushedFiles: async (options) => {
          const summary = await service.repairUnpushedFiles!(options);
          if (!options?.dryRun) await service.markDirty();
          return summary;
        },
      });
    },
  },
  {
    caseName: "repair-unpushed-keeps-fingerprint",
    bug: "repairUnpushedFiles advances the sync fingerprint",
    breakFixture: (fixture) => {
      const { service } = fixture.first;
      // Stamping the commit sequence after the repair's commit sends the
      // next pull down the fast path, which fetches nothing.
      let stamped = false;
      return withFirst(fixture, {
        ...service,
        repairUnpushedFiles: async (options) => {
          const summary = await service.repairUnpushedFiles!(options);
          if (!options?.dryRun) stamped = true;
          return summary;
        },
        pullChanged: (options) => {
          if (!stamped) return service.pullChanged(options);
          stamped = false;
          return Promise.resolve(0);
        },
      });
    },
  },
  {
    caseName: "repair-unpushed-classifies",
    bug: "repairUnpushedFiles uploads the files it reports as locally modified",
    breakFixture: (fixture) => {
      const { service } = fixture.first;
      return withFirst(fixture, {
        ...service,
        repairUnpushedFiles: async (options) => {
          const summary = await service.repairUnpushedFiles!(options);
          if (options?.dryRun || summary.locallyModified === 0) return summary;
          for (const relPath of summary.sampleModified) {
            await service.markDirty({ relPath });
          }
          await service.pushChanged();
          return summary;
        },
      });
    },
  },
  {
    caseName: "repair-unpushed-peer-deleted",
    bug: "repairUnpushedFiles uploads a copy a peer deleted",
    breakFixture: (fixture) => {
      const { service } = fixture.first;
      return withFirst(fixture, {
        ...service,
        repairUnpushedFiles: async (options) => {
          const summary = await service.repairUnpushedFiles!(options);
          const resurrected = {
            ...summary,
            unpushed: summary.unpushed + summary.peerDeleted,
            samplePaths: [...summary.samplePaths, ...summary.samplePeerDeleted],
            peerDeleted: 0,
            samplePeerDeleted: [],
          };
          if (options?.dryRun || summary.peerDeleted === 0) return resurrected;
          for (const relPath of summary.samplePeerDeleted) {
            await service.markDirty({ relPath });
          }
          await service.pushChanged();
          return resurrected;
        },
      });
    },
  },
  {
    caseName: "repair-unpushed-already-present",
    bug: "repairUnpushedFiles overwrites a key the remote holds",
    breakFixture: (fixture) => {
      const { service } = fixture.first;
      return withFirst(fixture, {
        ...service,
        repairUnpushedFiles: async (options) => {
          const summary = await service.repairUnpushedFiles!(options);
          if (options?.dryRun || summary.alreadyPresent === 0) return summary;
          for (const relPath of summary.sampleAlreadyPresent) {
            await service.markDirty({ relPath });
          }
          await service.pushChanged();
          return summary;
        },
      });
    },
  },
  {
    caseName: "path-scoped-push",
    bug: "a push of named paths pushes every marked path",
    remoteOptions: { capabilities: PATH_SCOPED },
    breakFixture: (fixture) => {
      const { service } = fixture.first;
      return withFirst(fixture, {
        ...service,
        pushChanged: (options) =>
          service.pushChanged(
            options?.relPaths ? { ...options, relPaths: undefined } : options,
          ),
      });
    },
  },
  {
    caseName: "path-scoped-push-unmarked",
    bug: "a push of named paths pushes only those that are marked",
    remoteOptions: { capabilities: PATH_SCOPED },
    breakFixture: (fixture) => {
      const { service } = fixture.first;
      const marked = new Set<string>();
      return withFirst(fixture, {
        ...service,
        markDirty: async (options) => {
          if (options?.relPath) marked.add(options.relPath);
          await service.markDirty(options);
        },
        pushChanged: async (options) => {
          if (!options?.relPaths) return await service.pushChanged(options);
          const relPaths = options.relPaths.filter((path) =>
            [...marked].some((mark) =>
              mark === path || mark.startsWith(`${path}/`)
            )
          );
          if (relPaths.length === 0) return 0;
          return await service.pushChanged({ ...options, relPaths });
        },
      });
    },
  },
  {
    caseName: "path-scoped-push-under-bulk",
    bug: "under a bulk mark a push of named paths walks the whole cache",
    remoteOptions: { capabilities: PATH_SCOPED },
    breakFixture: (fixture) => {
      const { service } = fixture.first;
      let bulk = false;
      return withFirst(fixture, {
        ...service,
        markDirty: async (options) => {
          if (!options?.relPath) bulk = true;
          await service.markDirty(options);
        },
        pushChanged: async (options) => {
          const whole = !options?.relPaths || bulk;
          if (whole) bulk = false;
          return await service.pushChanged(
            whole ? { ...options, relPaths: undefined } : options,
          );
        },
      });
    },
  },
  {
    caseName: "path-scoped-push-keeps-pull",
    bug: "a pull after a push of named paths takes the fast path",
    remoteOptions: { capabilities: PATH_SCOPED },
    breakFixture: (fixture) => {
      const { service } = fixture.first;
      let armed = false;
      return withFirst(fixture, {
        ...service,
        pushChanged: async (options) => {
          const pushed = await service.pushChanged(options);
          armed = options?.relPaths !== undefined;
          return pushed;
        },
        pullChanged: (options) =>
          armed ? Promise.resolve(0) : service.pullChanged(options),
      });
    },
  },
  {
    caseName: "path-scoped-push-failed-keeps-marks",
    bug: "a rejected push of named paths drops their marks",
    remoteOptions: { capabilities: PATH_SCOPED },
    breakFixture: (fixture) => {
      const { service } = fixture.first;
      return withFirst(fixture, {
        ...service,
        pushChanged: async (options) => {
          try {
            return await service.pushChanged(options);
          } catch (error) {
            if (options?.relPaths) await service.clearDirty!(options.relPaths);
            throw error;
          }
        },
      });
    },
  },
  {
    caseName: "scoped-pull-confined",
    bug:
      "a service declares confined scoped pulls but pulls every behavior, as the S3 and GCS fallback for a behavior with no data shard does",
    remoteOptions: { capabilities: CONFINED.capabilities },
    breakFixture: (fixture) => fixture,
  },
  ...migrationReadBreaks(false),
  ...migrationReadBreaks(true),
  {
    caseName: "remote-index-object-keys-namespaced",
    bug:
      "a namespace's root-key entry reports the namespaced key, which holds no object",
    breakFixture: (fixture) =>
      withRemoteIndex(
        fixture,
        "second",
        (entry) =>
          entry.objectKey === entry.relPath
            ? { ...entry, objectKey: `conformance-ns/${entry.relPath}` }
            : entry,
        true,
      ),
  },
  ...controlPlaneBreaks(),
  ...migrationNonceBreaks(),
  {
    caseName: "remote-index-matches-push-monolith",
    bug: "on a monolith index the offered md5 is not the bytes' MD5",
    options: {
      monolithFactory: inMemoryRemoteFactory(
        { monolithIndex: true },
        true,
        (fixture) => withRemoteIndex(fixture, "second", wrongMd5),
      ),
    },
    breakFixture: (fixture) => fixture,
  },
  {
    caseName: "remote-index-reports-missing-object-monolith",
    bug: "on a monolith index an entry whose object is gone still reports one",
    options: {
      monolithFactory: inMemoryRemoteFactory(
        { monolithIndex: true },
        true,
        (fixture) => withRemoteIndex(fixture, "second", inventObject),
      ),
    },
    breakFixture: (fixture) => fixture,
  },
  {
    caseName: "control-plane-candidates-not-merged-monolith",
    bug:
      "readControlPlane merges the root candidates into the namespace's own keys",
    options: {
      monolithFactory: inMemoryRemoteFactory(
        { monolithIndex: true },
        true,
        (fixture) =>
          withControlPlane(fixture, async (read, options) => {
            const snapshot = await read(options);
            const own: ControlPlaneEntry[] = [];
            for await (const entry of snapshot.own) own.push(entry);
            for (const candidate of snapshot.rootCandidates) {
              own.push({ ...candidate, bytes: new Uint8Array() });
            }
            return {
              own: (async function* () {
                yield* own;
              })(),
              rootCandidates: snapshot.rootCandidates,
            };
          }),
      ),
    },
    breakFixture: (fixture) => fixture,
  },
];

/** Rewrites each entry `readRemoteIndex` yields on one of the services. */
function withRemoteIndex(
  fixture: InMemoryRoundTripFixture,
  which: "first" | "second",
  change: (entry: RemoteIndexEntry) => RemoteIndexEntry,
  namespacedOnly = false,
): SyncServiceRoundTripFixture {
  const service = fixture[which].service;
  const broken = {
    ...service,
    readRemoteIndex: async (options?: RemoteIndexOptions) => {
      const snapshot = await service.readRemoteIndex!(options);
      if (namespacedOnly && options?.namespace === undefined) return snapshot;
      return {
        fingerprint: snapshot.fingerprint,
        entries: (async function* () {
          for await (const entry of snapshot.entries) yield change(entry);
        })(),
      };
    },
  };
  return which === "first"
    ? withFirst(fixture, broken)
    : withSecond(fixture, broken);
}

/** A 32-hex md5 that is not the object's MD5. */
const wrongMd5 = (entry: RemoteIndexEntry): RemoteIndexEntry =>
  entry.object === undefined
    ? entry
    : { ...entry, object: { ...entry.object, md5: "0".repeat(32) } };

/** An object made up from the index entry, as if the listing were not read. */
const inventObject = (entry: RemoteIndexEntry): RemoteIndexEntry => ({
  ...entry,
  object: entry.object ?? { size: entry.size, version: "invented" },
});

type ReadControlPlane = NonNullable<DatastoreSyncService["readControlPlane"]>;

/** The second service with `readControlPlane` replaced by `change`. */
function withControlPlane(
  fixture: InMemoryRoundTripFixture,
  change: (
    read: ReadControlPlane,
    options?: ControlPlaneSnapshotOptions,
  ) => Promise<ControlPlaneSnapshot>,
): SyncServiceRoundTripFixture {
  const service = fixture.second.service;
  const read = service.readControlPlane!.bind(service) as ReadControlPlane;
  return withSecond(fixture, {
    ...service,
    readControlPlane: (options?: ControlPlaneSnapshotOptions) =>
      change(read, options),
  });
}

/** a break applied to the second service and every one reconnected on its cache */
function withEverySecond(
  fixture: InMemoryRoundTripFixture,
  wrap: (service: DatastoreSyncService) => DatastoreSyncService,
): SyncServiceRoundTripFixture {
  const reconnect = fixture.reconnectSecond;
  return {
    ...withSecond(fixture, wrap(fixture.second.service)),
    ...(reconnect ? { reconnectSecond: () => wrap(reconnect()) } : {}),
  };
}

/** Each read method dropping the migration nonce it was given. */
function migrationNonceBreaks(): BrokenImplementation[] {
  return [
    {
      caseName: "migration-nonce-remote-index",
      bug: "readRemoteIndex drops the migration nonce",
      breakFixture: (fixture) =>
        withEverySecond(fixture, (service) => ({
          ...service,
          readRemoteIndex: (options?: RemoteIndexOptions) =>
            service.readRemoteIndex!({ ...options, migrationNonce: undefined }),
        })),
    },
    {
      caseName: "migration-nonce-control-plane",
      bug: "readControlPlane drops the migration nonce",
      breakFixture: (fixture) =>
        withEverySecond(fixture, (service) => ({
          ...service,
          readControlPlane: (options?: ControlPlaneSnapshotOptions) =>
            service.readControlPlane!({
              ...options,
              migrationNonce: undefined,
            }),
        })),
    },
    {
      caseName: "migration-nonce-fetch",
      bug: "fetchContent drops the migration nonce",
      breakFixture: (fixture) =>
        withEverySecond(fixture, (service) => ({
          ...service,
          fetchContent: (relPath: string, options?: DatastoreSyncOptions) =>
            service.fetchContent!(relPath, {
              ...options,
              migrationNonce: undefined,
            }),
        })),
    },
  ];
}

/** The breaks for the control-plane read and index-version cases, in order. */
function controlPlaneBreaks(): BrokenImplementation[] {
  return [
    {
      caseName: "control-plane-read-scopes",
      bug: "readControlPlane ignores the namespace and reads the root plane",
      breakFixture: (fixture) => withControlPlane(fixture, (read) => read()),
    },
    {
      caseName: "control-plane-read-never-binds",
      bug: "readControlPlane binds the service to the namespace it reads",
      breakFixture: (fixture) => {
        const reconnect = fixture.reconnectSecond!;
        return {
          ...fixture,
          reconnectSecond: () => {
            const service = reconnect() as InMemorySyncService;
            const read = service.readControlPlane!.bind(service);
            return {
              ...service,
              readControlPlane: async (
                options?: ControlPlaneSnapshotOptions,
              ) => {
                // the store binds an unbound service, as S3's does
                await service.controlPlaneStore!().list("");
                return await read(options);
              },
            };
          },
        };
      },
    },
    {
      caseName: "control-plane-read-makes-no-writes",
      bug: "readControlPlane writes a control-plane record",
      breakFixture: (fixture) =>
        withControlPlane(fixture, async (read, options) => {
          await fixture.second.service.controlPlaneStore!().put(
            "conformance/written",
            new Uint8Array([1]),
          );
          return await read(options);
        }),
    },
    {
      caseName: "control-plane-read-skips",
      bug: "readControlPlane reads keys under skipPrefixes",
      breakFixture: (fixture) =>
        withControlPlane(fixture, (read, options) =>
          read(
            options === undefined
              ? undefined
              : { namespace: options.namespace, signal: options.signal },
          )),
    },
    {
      caseName: "control-plane-versions-move",
      bug: "readControlPlane gives every key the same version",
      breakFixture: (fixture) =>
        withControlPlane(fixture, async (read, options) => {
          const snapshot = await read(options);
          return {
            own: (async function* () {
              for await (const entry of snapshot.own) {
                yield { ...entry, version: "1" };
              }
            })(),
            rootCandidates: snapshot.rootCandidates,
          };
        }),
    },
    {
      caseName: "control-plane-candidates-not-merged",
      bug: "readControlPlane lists the namespace's own keys as root candidates",
      breakFixture: (fixture) =>
        withControlPlane(fixture, async (read, options) => {
          // only on a namespaced read, so control-plane-read-scopes passes first
          if (options?.namespace === undefined) return await read(options);
          const snapshot = await read(options);
          const own: ControlPlaneEntry[] = [];
          for await (const entry of snapshot.own) own.push(entry);
          return {
            own: (async function* () {
              yield* own;
            })(),
            rootCandidates: [
              ...snapshot.rootCandidates,
              ...own.map(({ key, objectKey, version, bytes }) => ({
                key,
                objectKey,
                version,
                bytes,
              })),
            ],
          };
        }),
    },
    {
      caseName: "index-versions-move",
      bug: "readRemoteIndex reports index versions that never move",
      breakFixture: (fixture) => {
        const service = fixture.second.service;
        return withSecond(fixture, {
          ...service,
          readRemoteIndex: async (options?: RemoteIndexOptions) => ({
            ...(await service.readRemoteIndex!(options)),
            indexVersions: { "index": "1" },
          }),
        });
      },
    },
  ];
}

/** The breaks for the read-only migration members, for both namespace forms. */
function migrationReadBreaks(namespaced: boolean): BrokenImplementation[] {
  const suffix = namespaced ? "-namespaced" : "";
  // A namespaced break shows only on namespaced calls, so the plain case,
  // which runs first, still passes.
  const breaks = (options?: { namespace?: string }) =>
    !namespaced || options?.namespace !== undefined;
  return [
    {
      caseName: `read-only-methods-make-no-writes${suffix}`,
      bug: "readRemoteIndex re-publishes the index it read",
      breakFixture: (fixture) => {
        const { service } = fixture.second;
        return withSecond(fixture, {
          ...service,
          readRemoteIndex: async (options) => {
            const snapshot = await service.readRemoteIndex!(options);
            if (!breaks(options)) return snapshot;
            const relPath =
              `data/conformance/republished-${crypto.randomUUID()}/raw`;
            const ns = options?.namespace;
            const rel = ns === undefined ? relPath : `${ns}/${relPath}`;
            await service.markDirty({ relPath: rel, namespace: ns });
            await Deno.mkdir(
              dirname(join(fixture.second.cacheDir, ...rel.split("/"))),
              { recursive: true },
            );
            await Deno.writeFile(
              join(fixture.second.cacheDir, ...rel.split("/")),
              new Uint8Array([1]),
            );
            await service.pushChanged(
              ns === undefined ? undefined : { namespace: ns },
            );
            return snapshot;
          },
        });
      },
    },
    {
      caseName: `remote-index-matches-push${suffix}`,
      bug: "the offered md5 is 32 hex but not the bytes' MD5",
      breakFixture: (fixture) =>
        withRemoteIndex(fixture, "second", wrongMd5, namespaced),
    },
    {
      caseName: `remote-index-reports-missing-object${suffix}`,
      bug: "an entry whose object is gone still reports one",
      breakFixture: (fixture) =>
        withRemoteIndex(fixture, "second", inventObject, namespaced),
    },
    {
      caseName: `local-sync-state-dirty${suffix}`,
      bug: "localSyncState never reports unpushed work",
      breakFixture: (fixture) => {
        const { service } = fixture.first;
        return withFirst(fixture, {
          ...service,
          localSyncState: async (options) => {
            const state = await service.localSyncState!(options);
            return breaks(options) ? { ...state, dirty: false } : state;
          },
        });
      },
    },
    {
      caseName: `local-sync-state-file-record${suffix}`,
      bug: "a file's record names a version other than the one it read",
      breakFixture: (fixture) => {
        const { service } = fixture.second;
        return withSecond(fixture, {
          ...service,
          localSyncState: async (options) => {
            const state = await service.localSyncState!(options);
            if (!breaks(options)) return state;
            return {
              ...state,
              fileRecord: (relPath: string) => {
                const record = state.fileRecord(relPath);
                return record && { ...record, readVersion: "not-read" };
              },
            };
          },
        });
      },
    },
    {
      caseName: `local-sync-state-writes-nothing${suffix}`,
      bug: "localSyncState rewrites a cache file with the same bytes and times",
      // Windows reports no inode, so a rewrite that keeps the times cannot show.
      ignore: Deno.build.os === "windows",
      breakFixture: (fixture) => {
        const { service, cacheDir } = fixture.second;
        return withSecond(fixture, {
          ...service,
          localSyncState: async (options) => {
            const state = await service.localSyncState!(options);
            if (!breaks(options)) return state;
            for await (const path of walkFiles(cacheDir)) {
              const bytes = await Deno.readFile(path);
              const { atime, mtime } = await Deno.stat(path);
              const temp = `${path}.rewrite`;
              await Deno.writeFile(temp, bytes);
              await Deno.rename(temp, path);
              // Same bytes and times: only the inode shows the rewrite.
              await Deno.utime(path, atime ?? new Date(), mtime ?? new Date());
              break;
            }
            return state;
          },
        });
      },
    },
    {
      caseName: `internal-paths${suffix}`,
      bug: "isInternalPath calls pushed data bookkeeping",
      breakFixture: (fixture) => {
        const { service } = fixture.second;
        // isInternalPath takes no options, so a namespaced break keys on
        // the namespace the last pull used.
        let lastNamespace: string | undefined;
        return withSecond(fixture, {
          ...service,
          pullChanged: (options) => {
            lastNamespace = options?.namespace;
            return service.pullChanged(options);
          },
          isInternalPath: (relPath) =>
            breaks({ namespace: lastNamespace }) ||
            service.isInternalPath!(relPath),
        });
      },
    },
    {
      caseName: `remote-index-version-changes${suffix}`,
      bug:
        "the version is a constant, as a GCS metageneration is for every fresh object",
      breakFixture: (fixture) => {
        const listed = withRemoteIndex(
          fixture,
          "second",
          (entry) =>
            entry.object === undefined
              ? entry
              : { ...entry, object: { ...entry.object, version: "1" } },
          namespaced,
        );
        const { service } = listed.second;
        return {
          ...listed,
          second: {
            ...listed.second,
            service: {
              ...service,
              localSyncState: async (options) => {
                const state = await service.localSyncState!(options);
                if (!breaks(options)) return state;
                return {
                  ...state,
                  fileRecord: (relPath: string) => {
                    const record = state.fileRecord(relPath);
                    return record && { ...record, readVersion: "1" };
                  },
                };
              },
            },
          },
        };
      },
    },
    {
      caseName: `remote-index-reads-the-listing${suffix}`,
      bug: "the object's size is taken from the index entry, not the listing",
      breakFixture: (fixture) =>
        withRemoteIndex(
          fixture,
          "second",
          (entry) =>
            entry.object === undefined
              ? entry
              : { ...entry, object: { ...entry.object, size: entry.size } },
          namespaced,
        ),
    },
    {
      caseName: `local-sync-state-persists${suffix}`,
      bug: "the download records live only in the service that made them",
      breakFixture: (fixture) => ({
        ...fixture,
        reconnectSecond: () => {
          const service = fixture.reconnectSecond!();
          return {
            ...service,
            localSyncState: async (options) => {
              const state = await service.localSyncState!(options);
              return breaks(options)
                ? { ...state, fileRecord: () => undefined }
                : state;
            },
          };
        },
      }),
    },
  ];
}

async function* walkFiles(dir: string): AsyncGenerator<string> {
  for await (const item of Deno.readDir(dir)) {
    const path = join(dir, item.name);
    if (item.isDirectory) yield* walkFiles(path);
    else yield path;
  }
}

Deno.test("assertSyncServiceRoundTripConformance: the broken implementations cover every case", () => {
  assertEquals(
    BROKEN_IMPLEMENTATIONS.map((broken) => broken.caseName),
    ALL_ROUND_TRIP_CASES,
  );
});

for (const broken of BROKEN_IMPLEMENTATIONS) {
  Deno.test({
    name:
      `assertSyncServiceRoundTripConformance: fails case "${broken.caseName}" when ${broken.bug}`,
    ignore: broken.ignore ?? false,
  }, async () => {
    const error = await assertRejects(
      () =>
        assertSyncServiceRoundTripConformance(
          inMemoryRemoteFactory(
            broken.remoteOptions,
            true,
            broken.breakFixture,
          ),
          broken.options,
        ),
      Error,
    );
    assertStringIncludes(
      error.message,
      `sync round-trip case "${broken.caseName}" failed:`,
    );
  });
}

Deno.test("assertSyncServiceRoundTripConformance: an option-skipped case never calls the factory", async () => {
  let calls = 0;
  const inner = inMemoryRemoteFactory();
  const result = await assertSyncServiceRoundTripConformance(() => {
    calls++;
    return inner();
  });
  // vanish-during-walk skips itself on Windows after its factory call.
  assertEquals(
    result.skipped.map((s) => s.name),
    Deno.build.os === "windows"
      ? ["pull-deletes", "vanish-during-walk", ...UNDECLARED, ...MONOLITH]
      : ["pull-deletes", ...UNDECLARED, ...MONOLITH],
  );
  // Neither the option-skipped case nor a monolith case without a factory builds one.
  assertEquals(calls, ALL_ROUND_TRIP_CASES.length - 1 - MONOLITH.length);
});

for (
  const [bug, change, reason] of [
    [
      "the md5 is left as base64, never a candidate",
      (entry: RemoteIndexEntry): RemoteIndexEntry =>
        entry.object === undefined ? entry : {
          ...entry,
          object: {
            ...entry.object,
            md5: Buffer.from(entry.object.md5 ?? "", "hex").toString("base64"),
          },
        },
      // Every case that reads the index refuses a malformed md5 first.
      "an offered md5 must be exactly 32 lowercase hex",
    ],
    [
      "the md5 is omitted",
      (entry: RemoteIndexEntry): RemoteIndexEntry =>
        entry.object === undefined
          ? entry
          : { ...entry, object: { ...entry.object, md5: undefined } },
      'sync round-trip case "remote-index-matches-push" failed:',
    ],
  ] as const
) {
  Deno.test(`assertSyncServiceRoundTripConformance: a content-digest backend fails when ${bug}`, async () => {
    const error = await assertRejects(
      () =>
        assertSyncServiceRoundTripConformance(
          inMemoryRemoteFactory(
            undefined,
            true,
            (fixture) => withRemoteIndex(fixture, "second", change),
          ),
        ),
      Error,
    );
    assertStringIncludes(error.message, reason);
  });
}

Deno.test("assertSyncServiceRoundTripConformance: a not-digest backend's 32-hex tags that are not MD5s pass remote-index-matches-push", async () => {
  const result = await assertSyncServiceRoundTripConformance(
    inMemoryRemoteFactory(undefined, true, (fixture) => ({
      ...withRemoteIndex(fixture, "second", wrongMd5),
      md5: "not-digest",
    })),
  );
  assertEquals(result.passed.includes("remote-index-matches-push"), true);
});
