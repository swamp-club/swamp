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

Deno.test({
  name:
    "bucket cut-over: killed after the migration marker, revert clears it by the run's nonce and v2 reads again",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "swamp-bucket-crash-" });
    const repoDir = join(root, "repo");
    const markerDir = join(root, "bucket");
    const lockRoot = join(root, "locks");
    for (const dir of [repoDir, markerDir, lockRoot]) {
      await Deno.mkdir(dir, { recursive: true });
    }
    let report: (message: CrashMessage) => void = () => {};
    const reported = new Promise<CrashMessage>((resolve) => report = resolve);
    const worker = await startLoadedWorker<CrashMessage>(
      new URL("./bucket_cutover_crash_worker.ts", import.meta.url),
      { loadTimeoutMs: 60_000, attempts: 3, onMessage: (m) => report(m) },
    );
    try {
      worker.postMessage(
        { root, repoDir, markerDir, lockRoot } satisfies CrashRequest,
      );
      const outcome = await reported;
      assertEquals(outcome, { marked: true });
      worker.terminate();

      const markerStore = new FileSystemControlPlaneStore(markerDir);
      const run = await readMigrationRun(repoDir, "crash");
      assertEquals(run?.state, "freezing");
      const marker = JSON.parse(
        new TextDecoder().decode((await markerStore.get("datastore-format"))!),
      );
      assertEquals(marker.migrating.nonce, run?.bucket?.nonce);

      await revertMigration(repoDir, "crash", {
        bucket: {
          markerStore,
          identity: {
            datastoreType: "@swamp/s3-datastore",
            datastorePath: lockRoot,
          },
        },
      });
      assertEquals(
        await markerStore.get("datastore-format"),
        null,
        "the marker that kept every v2 client out is gone",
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
