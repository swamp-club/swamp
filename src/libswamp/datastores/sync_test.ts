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

import { assertEquals } from "@std/assert";
import { assertErrors, collect } from "../testing.ts";
import { createLibSwampContext } from "../context.ts";
import {
  createDatastoreHydrateDeps,
  createDatastoreSyncDeps,
  datastoreSync,
  type DatastoreSyncDeps,
  type DatastoreSyncEvent,
} from "./sync.ts";
import { datastoreTypeRegistry } from "../../domain/datastore/datastore_type_registry.ts";
import type { DatastorePathResolver } from "../../domain/datastore/datastore_path_resolver.ts";
import type { CustomDatastoreConfig } from "../../domain/datastore/datastore_config.ts";
import type { DatastoreSyncOptions } from "../../domain/datastore/datastore_sync_service.ts";
import {
  markLockfilePublishPending,
  readLockfilePublishPending,
} from "../../infrastructure/persistence/pending_lockfile_publish.ts";
import { join } from "@std/path";

function makeDeps(
  overrides: Partial<DatastoreSyncDeps> = {},
): DatastoreSyncDeps {
  return {
    validateSyncSupport: () =>
      Promise.resolve({ supported: true, type: "custom" }),
    pushSync: () => Promise.resolve({ filesPushed: 5 }),
    pullSync: () => Promise.resolve({ filesPulled: 3 }),
    fullSync: () =>
      Promise.resolve({ filesPulled: 3, filesPushed: 5, errors: [] }),
    ...overrides,
  };
}

Deno.test("datastoreSync: push mode success", async () => {
  const deps = makeDeps();

  const events = await collect<DatastoreSyncEvent>(
    datastoreSync(createLibSwampContext(), deps, { mode: "push" }),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "syncing", mode: "push" });
  const completed = events[1] as Extract<
    DatastoreSyncEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.mode, "push");
  assertEquals(completed.data.filesPushed, 5);
  assertEquals(completed.data.filesPulled, undefined);
});

Deno.test("datastoreSync: pull mode success", async () => {
  const deps = makeDeps();

  const events = await collect<DatastoreSyncEvent>(
    datastoreSync(createLibSwampContext(), deps, { mode: "pull" }),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "syncing", mode: "pull" });
  const completed = events[1] as Extract<
    DatastoreSyncEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.mode, "pull");
  assertEquals(completed.data.filesPulled, 3);
  assertEquals(completed.data.filesPushed, undefined);
});

Deno.test("datastoreSync: full sync success", async () => {
  const deps = makeDeps();

  const events = await collect<DatastoreSyncEvent>(
    datastoreSync(createLibSwampContext(), deps, { mode: "sync" }),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "syncing", mode: "sync" });
  const completed = events[1] as Extract<
    DatastoreSyncEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.mode, "sync");
  assertEquals(completed.data.filesPulled, 3);
  assertEquals(completed.data.filesPushed, 5);
  assertEquals(completed.data.errors, []);
});

const syncSpyCalls: {
  method: string;
  options: DatastoreSyncOptions | undefined;
}[] = [];

const SYNC_TEST_TYPE = "test-sync-ns-threading";

if (!datastoreTypeRegistry.has(SYNC_TEST_TYPE)) {
  datastoreTypeRegistry.register({
    type: SYNC_TEST_TYPE,
    name: "Sync NS Test",
    description: "Test datastore for namespace threading",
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
            datastoreType: SYNC_TEST_TYPE,
          }),
      }),
      resolveDatastorePath: (repoDir: string) => `${repoDir}/.store`,
      createSyncService: () => ({
        pullChanged: (opts?: DatastoreSyncOptions) => {
          syncSpyCalls.push({ method: "pullChanged", options: opts });
          return Promise.resolve(1);
        },
        pushChanged: (opts?: DatastoreSyncOptions) => {
          syncSpyCalls.push({ method: "pushChanged", options: opts });
          return Promise.resolve(2);
        },
        markDirty: () => Promise.resolve(),
      }),
    }),
  });
}

function makeResolver(namespace?: string): DatastorePathResolver {
  const config: CustomDatastoreConfig = {
    type: SYNC_TEST_TYPE,
    config: {},
    datastorePath: "s3://bucket/path",
    cachePath: "/tmp/cache",
    ...(namespace ? { namespace } : {}),
  };
  return {
    localPath: (...segs: string[]) => `/tmp/local/${segs.join("/")}`,
    datastorePath: (...segs: string[]) => `/tmp/ds/${segs.join("/")}`,
    isDatastoreSubdir: () => true,
    isExcluded: () => false,
    resolvePath: (subdir: string, ...rest: string[]) =>
      `/tmp/ds/${subdir}/${rest.join("/")}`,
    config: () => config,
  };
}

Deno.test("createDatastoreSyncDeps: pushSync threads namespace from config", async () => {
  syncSpyCalls.length = 0;
  const deps = await createDatastoreSyncDeps(
    "/tmp/repo",
    makeResolver("my-ns"),
  );
  await deps.pushSync();

  const push = syncSpyCalls.find((c) => c.method === "pushChanged");
  assertEquals(push?.options?.namespace, "my-ns");
});

Deno.test("createDatastoreSyncDeps: pullSync threads namespace from config", async () => {
  syncSpyCalls.length = 0;
  const deps = await createDatastoreSyncDeps(
    "/tmp/repo",
    makeResolver("my-ns"),
  );
  await deps.pullSync();

  const pull = syncSpyCalls.find((c) => c.method === "pullChanged");
  assertEquals(pull?.options?.namespace, "my-ns");
});

Deno.test("createDatastoreSyncDeps: fullSync threads namespace to both push and pull", async () => {
  syncSpyCalls.length = 0;
  const deps = await createDatastoreSyncDeps(
    "/tmp/repo",
    makeResolver("my-ns"),
  );
  await deps.fullSync();

  const pull = syncSpyCalls.find((c) => c.method === "pullChanged");
  const push = syncSpyCalls.find((c) => c.method === "pushChanged");
  assertEquals(pull?.options?.namespace, "my-ns");
  assertEquals(push?.options?.namespace, "my-ns");
});

Deno.test("createDatastoreSyncDeps: omits namespace when config has none", async () => {
  syncSpyCalls.length = 0;
  const deps = await createDatastoreSyncDeps(
    "/tmp/repo",
    makeResolver(),
  );
  await deps.pushSync();

  const push = syncSpyCalls.find((c) => c.method === "pushChanged");
  assertEquals(push?.options?.namespace, undefined);
});

Deno.test("createDatastoreSyncDeps: a successful push or full sync clears an unrecorded pending lockfile publish and keeps a recorded one", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-sync-pending-" });
  try {
    await Deno.mkdir(join(dir, ".swamp"));
    const deps = await createDatastoreSyncDeps(dir, makeResolver("my-ns"));

    await markLockfilePublishPending(dir);
    await deps.pushSync();
    assertEquals((await readLockfilePublishPending(dir)).kind, "none");

    await markLockfilePublishPending(dir);
    await deps.fullSync();
    assertEquals((await readLockfilePublishPending(dir)).kind, "none");

    await markLockfilePublishPending(dir);
    await deps.pullSync();
    assertEquals((await readLockfilePublishPending(dir)).kind, "unknown");

    // a recorded change is the only copy of it: a push keeps it for the next
    // extension write to replay
    await markLockfilePublishPending(dir, { upserts: {}, removals: ["@a/x"] });
    await deps.pushSync();
    assertEquals((await readLockfilePublishPending(dir)).kind, "delta");
    await deps.fullSync();
    assertEquals((await readLockfilePublishPending(dir)).kind, "delta");
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test("datastoreSync: push without confirm yields preview when previewPush available", async () => {
  const deps = makeDeps({
    previewPush: () =>
      Promise.resolve({ total: 47, new: 12, changed: 35, deleted: 0 }),
  });

  const events = await collect<DatastoreSyncEvent>(
    datastoreSync(createLibSwampContext(), deps, { mode: "push" }),
  );

  assertEquals(events.length, 1);
  const preview = events[0] as Extract<DatastoreSyncEvent, { kind: "preview" }>;
  assertEquals(preview.kind, "preview");
  assertEquals(preview.data.mode, "push");
  assertEquals(preview.data.summary.total, 47);
  assertEquals(preview.data.summary.new, 12);
});

Deno.test("datastoreSync: a preview after publishing what earlier runs left carries the counts", async () => {
  const deps = makeDeps({
    previewPush: () =>
      Promise.resolve({ total: 2, new: 2, changed: 0, deleted: 0 }),
  });

  const events = await collect<DatastoreSyncEvent>(
    datastoreSync(createLibSwampContext(), deps, {
      mode: "push",
      recordedVersions: { published: 3, dropped: 1, runsSettled: 1 },
    }),
  );

  const preview = events[0] as Extract<DatastoreSyncEvent, { kind: "preview" }>;
  assertEquals(preview.kind, "preview");
  assertEquals(preview.data.recordedVersionsPublished, 3);
  assertEquals(preview.data.recordedVersionsDropped, 1);
  assertEquals(preview.data.interruptedRunsPublished, 1);
});

Deno.test("datastoreSync: push with confirm skips preview and pushes", async () => {
  const deps = makeDeps({
    previewPush: () =>
      Promise.resolve({ total: 47, new: 12, changed: 35, deleted: 0 }),
  });

  const events = await collect<DatastoreSyncEvent>(
    datastoreSync(createLibSwampContext(), deps, {
      mode: "push",
      confirm: true,
    }),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "syncing", mode: "push" });
  const completed = events[1] as Extract<
    DatastoreSyncEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.filesPushed, 5);
});

Deno.test("datastoreSync: push without previewPush dep pushes directly", async () => {
  const deps = makeDeps();

  const events = await collect<DatastoreSyncEvent>(
    datastoreSync(createLibSwampContext(), deps, { mode: "push" }),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "syncing", mode: "push" });
  assertEquals(events[1].kind, "completed");
});

Deno.test("datastoreSync: push preview with zero total pushes directly", async () => {
  const deps = makeDeps({
    previewPush: () =>
      Promise.resolve({ total: 0, new: 0, changed: 0, deleted: 0 }),
  });

  const events = await collect<DatastoreSyncEvent>(
    datastoreSync(createLibSwampContext(), deps, { mode: "push" }),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "syncing", mode: "push" });
  assertEquals(events[1].kind, "completed");
});

Deno.test("datastoreSync: push blocked when un-migrated data exists", async () => {
  const deps = makeDeps({
    checkUnmigratedData: () =>
      Promise.resolve({
        unmigrated: true,
        directories: ["data", "outputs"],
        namespace: "infra",
      }),
  });

  const error = await assertErrors<DatastoreSyncEvent>(
    datastoreSync(createLibSwampContext(), deps, { mode: "push" }),
    "unmigrated_data",
  );
  assertEquals(error.message.includes("un-migrated data"), true);
  assertEquals(error.message.includes("data, outputs"), true);
});

Deno.test("datastoreSync: sync blocked when un-migrated data exists", async () => {
  const deps = makeDeps({
    checkUnmigratedData: () =>
      Promise.resolve({
        unmigrated: true,
        directories: ["data"],
        namespace: "my-ns",
      }),
  });

  const error = await assertErrors<DatastoreSyncEvent>(
    datastoreSync(createLibSwampContext(), deps, { mode: "sync" }),
    "unmigrated_data",
  );
  assertEquals(error.message.includes("un-migrated data"), true);
});

Deno.test("datastoreSync: pull not blocked by un-migrated data", async () => {
  const deps = makeDeps({
    checkUnmigratedData: () =>
      Promise.resolve({
        unmigrated: true,
        directories: ["data"],
        namespace: "my-ns",
      }),
  });

  const events = await collect<DatastoreSyncEvent>(
    datastoreSync(createLibSwampContext(), deps, { mode: "pull" }),
  );

  assertEquals(events.length, 2);
  assertEquals(events[1].kind, "completed");
});

Deno.test("datastoreSync: unsupported datastore type yields error", async () => {
  const deps = makeDeps({
    validateSyncSupport: () =>
      Promise.resolve({
        supported: false,
        type: "filesystem",
        errorMessage:
          "Datastore sync is only available for sync-capable custom datastores.",
      }),
  });

  const error = await assertErrors<DatastoreSyncEvent>(
    datastoreSync(createLibSwampContext(), deps, { mode: "sync" }),
    "sync_not_supported",
  );
  assertEquals(
    error.message,
    "Datastore sync is only available for sync-capable custom datastores.",
  );
});

Deno.test("datastoreSync: hydrate mode drains what the checkout owes and reports the count", async () => {
  let drained = 0;
  const deps = createDatastoreHydrateDeps(() => {
    drained++;
    return Promise.resolve({ hydrated: 7 });
  });

  const events = await collect<DatastoreSyncEvent>(
    datastoreSync(createLibSwampContext(), deps, { mode: "hydrate" }),
  );

  assertEquals(drained, 1);
  assertEquals(events, [
    { kind: "syncing", mode: "hydrate" },
    { kind: "completed", data: { mode: "hydrate", filesHydrated: 7 } },
  ]);
});

Deno.test("datastoreSync: hydrate mode on a datastore that owes nothing is refused", async () => {
  const events = await collect<DatastoreSyncEvent>(
    datastoreSync(
      createLibSwampContext(),
      createDatastoreHydrateDeps(undefined),
      { mode: "hydrate" },
    ),
  );
  assertEquals(events.length, 1);
  const [event] = events;
  assertEquals(event.kind, "error");
  if (event.kind === "error") {
    assertEquals(event.error.code, "hydrate_not_supported");
  }
});

Deno.test("datastoreSync: push and sync report the recorded versions settled first", async () => {
  for (const mode of ["push", "sync"] as const) {
    const events = await collect<DatastoreSyncEvent>(
      datastoreSync(createLibSwampContext(), makeDeps(), {
        mode,
        confirm: true,
        recordedVersions: { published: 2, dropped: 1 },
      }),
    );
    const completed = events.at(-1) as Extract<
      DatastoreSyncEvent,
      { kind: "completed" }
    >;
    assertEquals(completed.data.recordedVersionsPublished, 2);
    assertEquals(completed.data.recordedVersionsDropped, 1);
  }
});

Deno.test("datastoreSync: no recorded versions leaves the fields out", async () => {
  const events = await collect<DatastoreSyncEvent>(
    datastoreSync(createLibSwampContext(), makeDeps(), {
      mode: "push",
      confirm: true,
      recordedVersions: { published: 0, dropped: 0 },
    }),
  );
  const completed = events.at(-1) as Extract<
    DatastoreSyncEvent,
    { kind: "completed" }
  >;
  assertEquals("recordedVersionsPublished" in completed.data, false);
  assertEquals("recordedVersionsDropped" in completed.data, false);
});

Deno.test("datastoreSync: interrupted runs settled first are reported only when there were any", async () => {
  const withRuns = await collect<DatastoreSyncEvent>(
    datastoreSync(createLibSwampContext(), makeDeps(), {
      mode: "sync",
      recordedVersions: { published: 0, dropped: 0, runsSettled: 2 },
    }),
  );
  const completed = withRuns.at(-1) as Extract<
    DatastoreSyncEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.interruptedRunsPublished, 2);
  assertEquals("recordedVersionsPublished" in completed.data, false);

  const without = await collect<DatastoreSyncEvent>(
    datastoreSync(createLibSwampContext(), makeDeps(), {
      mode: "sync",
      recordedVersions: { published: 0, dropped: 0, runsSettled: 0 },
    }),
  );
  const done = without.at(-1) as Extract<
    DatastoreSyncEvent,
    { kind: "completed" }
  >;
  assertEquals("interruptedRunsPublished" in done.data, false);
});
