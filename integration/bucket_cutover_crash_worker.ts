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
// stands in for a migrate-v3 cut-over killed part-way: it rehearses, takes
// the freeze over a file-backed marker and locks, reports at the point the
// test asked for, and parks there until the test terminates it

import "../src/domain/models/models.ts";
import { walk } from "@std/fs";
import { dirname, join, relative } from "@std/path";
import { createInMemoryRemote } from "../packages/testing/in_memory_remote.ts";
import type { DatastoreProvider } from "../src/domain/datastore/datastore_provider.ts";
import type { DatastoreSyncService } from "../src/domain/datastore/datastore_sync_service.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { LOADED } from "./graph_worker.ts";
import { FileLock } from "../src/infrastructure/persistence/file_lock.ts";
import { FileSystemControlPlaneStore } from "../src/infrastructure/persistence/fs_control_plane_store.ts";
import type { FreezeControlPlane } from "../src/infrastructure/datastore_v3/migration/bucket_freeze.ts";
import { V3_BUCKET_MIGRATION_MIN_EXTENSION_VERSION } from "../src/domain/datastore/v3_hosting.ts";
import { v2StoreFixture } from "../src/infrastructure/datastore_v3/migration/v2_store_fixture.ts";
import {
  type BucketCutOverDeps,
  bucketCutOverToBuilt,
  type BucketSourceIdentity,
  rehearseBucketMigration,
} from "../src/infrastructure/datastore_v3/migration/migration_runner.ts";

export interface CrashRequest {
  readonly root: string;
  readonly repoDir: string;
  readonly markerDir: string;
  readonly lockRoot: string;
  /** after the run records its nonce but before the marker, or once the marker is down */
  readonly crashAt: "before-marker" | "after-marker";
  readonly ttlMs: number;
  readonly identity: BucketSourceIdentity;
}

export type CrashMessage =
  | { readonly crashed: CrashRequest["crashAt"] }
  | { readonly failed: string };

const park = () => new Promise<never>(() => {});

declare const self: Worker;

await initializeLogging({});
self.postMessage(LOADED);

self.onmessage = async (event: MessageEvent<CrashRequest>) => {
  const { root, repoDir, markerDir, lockRoot, crashAt, ttlMs } = event.data;
  try {
    await using store = await v2StoreFixture([
      { kind: "save", model: 0, name: 0, bytes: 100, keep: 10 },
    ]);
    const remote = createInMemoryRemote({ controlPlane: true });
    const writerCache = join(root, "writer");
    const cacheRoot = join(root, "cache");
    await Deno.mkdir(writerCache, { recursive: true });
    await Deno.mkdir(cacheRoot, { recursive: true });
    for await (const entry of walk(join(store.datastoreRoot, "data"))) {
      if (!entry.isFile || entry.name.startsWith("_catalog")) continue;
      const rel = relative(store.datastoreRoot, entry.path);
      await Deno.mkdir(dirname(join(writerCache, rel)), { recursive: true });
      await Deno.copyFile(entry.path, join(writerCache, rel));
    }
    const writer = remote.connect(writerCache);
    await writer.markDirty();
    await writer.pushChanged();
    const reader = remote.connect(cacheRoot);
    await reader.pullChanged();
    const files = new FileSystemControlPlaneStore(markerDir);
    const markerStore: FreezeControlPlane = {
      get: (key) => files.get(key),
      list: (prefix) => files.list(prefix),
      delete: (key) => files.delete(key),
      put: async (key, bytes) => {
        const migrating = key === "datastore-format" &&
          new TextDecoder().decode(bytes).includes('"migrating"');
        if (migrating && crashAt === "before-marker") {
          self.postMessage({ crashed: crashAt } satisfies CrashMessage);
          await park();
        }
        await files.put(key, bytes);
      },
    };
    const provider = {
      createLock: (_path: string, options?: Record<string, unknown>) =>
        new FileLock(lockRoot, { ...options, sameHostPidCheck: false }),
      datastoreWideLease: true,
      datastoreControlPlaneStore: () => markerStore,
      storage: () => {
        throw new Error("unused");
      },
      replicaTarget: () => {
        throw new Error("unused");
      },
      replicaPaths: () => {
        throw new Error("unused");
      },
    } as unknown as DatastoreProvider;
    const setup = {
      repoDir,
      v2Root: cacheRoot,
      layout: "bucket" as const,
      targetPath: join(root, "target"),
      runId: "crash",
    };
    const deps: BucketCutOverDeps = {
      service: reader as unknown as DatastoreSyncService,
      source: {
        kind: "bucket",
        identity: event.data.identity,
        read: "cache",
        cacheRoot,
      },
      provider,
      datastorePath: lockRoot,
      markerStore,
      extension: {
        name: "@swamp/s3-datastore",
        version: V3_BUCKET_MIGRATION_MIN_EXTENSION_VERSION,
      },
      ttlMs,
      writtenBy: "test",
      scanProcesses: () => Promise.resolve([]),
      verify: async () => {
        // the marker is down and the run is recorded: die here
        self.postMessage({ crashed: "after-marker" } satisfies CrashMessage);
        await park();
        return { ok: true, mismatches: [] };
      },
    };
    const signal = AbortSignal.timeout(120_000);
    await rehearseBucketMigration(setup, deps, {
      signal,
      verify: () => Promise.resolve({ ok: true, mismatches: [] }),
    });
    await bucketCutOverToBuilt(setup, deps, { signal });
  } catch (error) {
    self.postMessage({ failed: String(error) } satisfies CrashMessage);
  }
};
