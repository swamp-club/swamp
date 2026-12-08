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
import { join } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
import type { DatastoreProvider } from "../src/domain/datastore/datastore_provider.ts";
import { FileLock } from "../src/infrastructure/persistence/file_lock.ts";
import { FileSystemControlPlaneStore } from "../src/infrastructure/persistence/fs_control_plane_store.ts";
import {
  readMigrationRun,
  revertMigration,
} from "../src/infrastructure/datastore_v3/migration/migration_runner.ts";
import type {
  CrashMessage,
  CrashRequest,
} from "./bucket_cutover_crash_worker.ts";
import { startLoadedWorker } from "./graph_worker.ts";
import { v2StoreFixture } from "../src/infrastructure/datastore_v3/migration/v2_store_fixture.ts";

const noScan = () => Promise.resolve([]);

const identityAt = (lockRoot: string) => ({
  datastoreType: "@swamp/s3-datastore",
  datastorePath: lockRoot,
  locator: { bucket: "crash-bucket" },
});

/** the dead worker's lock stays fresh for its TTL; revert waits it out */
async function revertOnceStale(
  repoDir: string,
  markerStore: FileSystemControlPlaneStore,
  lockRoot: string,
): Promise<void> {
  const provider = {
    createLock: (_path: string, options?: Record<string, unknown>) =>
      new FileLock(lockRoot, { ...options, sameHostPidCheck: false }),
  } as unknown as DatastoreProvider;
  await waitFor(
    async () => {
      try {
        await revertMigration(repoDir, "crash", {
          scan: noScan,
          bucket: {
            markerStore,
            identity: identityAt(lockRoot),
            provider,
            datastorePath: lockRoot,
          },
        });
        return true;
      } catch (error) {
        if (!String(error).includes("still running in another process")) {
          throw error;
        }
        return false;
      }
    },
    "the dead cut-over's lock to go stale",
    { timeoutMs: 30_000 },
  );
}

for (const crashAt of ["before-marker", "after-marker"] as const) {
  Deno.test({
    name:
      `bucket cut-over: killed ${crashAt}, revert, once its lock is stale, leaves v2's own marker byte for byte`,
    sanitizeResources: false,
    sanitizeOps: false,
    fn: async () => {
      const root = await Deno.makeTempDir({ prefix: "swamp-bucket-crash-" });
      await using store = await v2StoreFixture([
        { kind: "save", model: 0, name: 0, bytes: 100, keep: 10 },
      ]);
      const repoDir = join(root, "repo");
      const markerDir = join(root, "bucket");
      const lockRoot = join(root, "locks");
      for (const dir of [repoDir, markerDir, lockRoot]) {
        await Deno.mkdir(dir, { recursive: true });
      }
      const prior = '{"format":2,"writtenBy":"swamp 2026.11.30.1"}';
      const markerStore = new FileSystemControlPlaneStore(markerDir);
      await markerStore.put(
        "datastore-format",
        new TextEncoder().encode(prior),
      );
      let report: (message: CrashMessage) => void = () => {};
      const reported = new Promise<CrashMessage>((resolve) => report = resolve);
      const worker = await startLoadedWorker<CrashMessage>(
        new URL("./bucket_cutover_crash_worker.ts", import.meta.url),
        { loadTimeoutMs: 60_000, attempts: 3, onMessage: (m) => report(m) },
      );
      try {
        worker.postMessage(
          {
            root,
            repoDir,
            markerDir,
            lockRoot,
            crashAt,
            ttlMs: 1_500,
            identity: identityAt(lockRoot),
            v2DatastoreRoot: store.datastoreRoot,
          } satisfies CrashRequest,
        );
        assertEquals(await reported, { crashed: crashAt });
        worker.terminate();

        const run = await readMigrationRun(repoDir, "crash");
        assertEquals(run?.state, "freezing");
        assertEquals(run?.bucket?.priorMarkerBase64, btoa(prior));
        const current = new TextDecoder().decode(
          (await markerStore.get("datastore-format"))!,
        );
        if (crashAt === "after-marker") {
          assertEquals(JSON.parse(current).migrating.nonce, run?.bucket?.nonce);
        } else {
          assertEquals(current, prior);
        }

        await revertOnceStale(repoDir, markerStore, lockRoot);
        assertEquals(
          new TextDecoder().decode(
            (await markerStore.get("datastore-format"))!,
          ),
          prior,
        );
        assertEquals(
          (await readMigrationRun(repoDir, "crash"))?.state,
          "reverted",
        );
      } finally {
        worker.terminate();
        await Deno.remove(root, { recursive: true }).catch(() => {});
      }
    },
  });
}
