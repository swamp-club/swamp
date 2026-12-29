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
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import { waitFor } from "@swamp-club/swamp-testing";
import {
  dataKey,
  modelCommit,
  savePut,
  versionOp,
} from "../src/domain/datastore_v3/v3_test_helpers.ts";
import { readModelStateDir } from "../src/infrastructure/datastore_v3/record_path_guard.ts";
import { applyV3LeaderChanges } from "../src/infrastructure/datastore_v3/serve_feed.ts";
import { READ_MODEL_STATE_FILE } from "../src/infrastructure/datastore_v3/sqlite_read_model.ts";
import { initializeV3Datastore } from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import {
  closeV3Datastores,
  openV3DatastoreAt,
  type V3DatastoreConfig,
  v3DatastoreFor,
  V3MaintenanceTimer,
} from "../src/infrastructure/datastore_v3/v3_repo_context.ts";

function unsynced(repoDir: string): number {
  const db = new DatabaseSync(
    join(readModelStateDir(repoDir), READ_MODEL_STATE_FILE),
    { readOnly: true },
  );
  try {
    return (db.prepare("SELECT count(*) AS n FROM unsynced_keys").get() as {
      n: number;
    }).n;
  } finally {
    db.close();
  }
}

Deno.test({
  name:
    "a serve follower syncs the files the leader's commits wrote, so its list of unsynced files empties (swamp-club#6449)",
  // no boot can be named there, so every file is synced as it is written
  ignore: Deno.build.os === "windows",
  async fn() {
    const dir = await Deno.makeTempDir({ prefix: "swamp-follower-sync-" });
    const config: V3DatastoreConfig = {
      type: "filesystem",
      path: join(dir, "datastore"),
    };
    const leaderDir = join(dir, "leader");
    const followerDir = join(dir, "follower");
    let timer: V3MaintenanceTimer | undefined;
    try {
      await initializeV3Datastore(config.path, "test");
      const leader = v3DatastoreFor(leaderDir, config);
      const follower = v3DatastoreFor(followerDir, config);
      const lead = async (seq: number) => {
        const name = `item-${seq}`;
        await leader.commitStore.append(
          modelCommit(seq, [await savePut(name, 1), versionOp(name, 1)]),
        );
        await applyV3LeaderChanges(followerDir, config, []);
        assert(
          (await Deno.stat(
            join(
              followerDir,
              ".swamp",
              ...dataKey(name, 1).toString().split("/"),
            ),
          )).isFile,
        );
      };
      await lead(1);
      await lead(2);
      assert(unsynced(followerDir) > 0, "the follower listed no files");

      timer = new V3MaintenanceTimer(follower, 5);
      timer.startFollowing(() => openV3DatastoreAt(followerDir, config));
      await waitFor(() => unsynced(followerDir) === 0, "the first sync");
      await lead(3);
      await waitFor(() => unsynced(followerDir) === 0, "a later sync");
      assertEquals(follower.commitStore.highWaterMark().cursor, 3);
    } finally {
      await timer?.stop();
      await closeV3Datastores();
      if (Deno.build.os === "windows") {
        await Deno.remove(dir, { recursive: true }).catch(() => {});
      } else {
        await Deno.remove(dir, { recursive: true });
      }
    }
  },
});

Deno.test("serve starts the follower's file sync once its leadership has started as a follower (swamp-club#6449)", async () => {
  const source = await Deno.readTextFile(
    new URL("../src/cli/commands/serve.ts", import.meta.url),
  );
  const started = source.indexOf("await leadership.start(");
  const sync = source.indexOf("v3Maintenance?.startFollowing(");
  assert(started > 0 && sync > started, "the sync does not follow the start");
  assert(
    source.slice(started, sync).includes('leadership.role === "follower"'),
    "the sync is not the follower's",
  );
});
