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

import { assert } from "@std/assert";
import { join } from "@std/path";
import {
  modelCommit,
  savePut,
  versionOp,
} from "../src/domain/datastore_v3/v3_test_helpers.ts";
import { ServeCatchUp } from "../src/infrastructure/datastore_v3/serve_catch_up.ts";
import {
  FOLLOW_COMPACTION_BUDGET_MS,
  FOLLOW_COMPACTION_THRESHOLD,
  ServeCompactionFollower,
} from "../src/infrastructure/datastore_v3/serve_compaction_follow.ts";
import {
  clearServeUnreachableLatches,
  ServeDatastoreClient,
} from "../src/infrastructure/datastore_v3/serve_datastore_client.ts";
import { removeTempDir } from "../src/infrastructure/datastore_v3/serve_upstream_test_helpers.ts";
import { ServeUpstreamState } from "../src/infrastructure/datastore_v3/serve_upstream_state.ts";
import { SqliteCommitStore } from "../src/infrastructure/datastore_v3/sqlite_commit_store.ts";
import { withServer, writer } from "./serve_datastore_api_harness.ts";

/** what a load balancer in front of serve adds to the base index's answer */
const BASE_INDEX_DELAY_MS = 1_500;

Deno.test({
  name:
    "serve compaction follow: a member's copy follows serve's compaction at command end though serve's base index takes longer than the command's follow budget",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(writer(), async (server) => {
      const serveStore = server.v3.commitStore;
      const commits = FOLLOW_COMPACTION_THRESHOLD + 100;
      for (let seq = 1; seq <= commits; seq++) {
        await serveStore.append(
          modelCommit(seq, [await savePut("out", seq), versionOp("out", seq)]),
        );
      }
      const origin = new URL(server.url).origin;
      const client = new ServeDatastoreClient({
        baseUrl: origin,
        token: "alice-token",
        fetch: async (input, init) => {
          const url = new URL(input instanceof Request ? input.url : input);
          if (url.pathname.endsWith("/base/index")) {
            await new Promise((done) => setTimeout(done, BASE_INDEX_DELAY_MS));
          }
          return await fetch(input, init);
        },
      });
      const dir = await Deno.makeTempDir({ prefix: "swamp-follow-it-" });
      const copy = SqliteCommitStore.open(join(dir, "commits.db"), {
        follower: true,
      });
      const state = ServeUpstreamState.open(join(dir, "serve_upstream.db"));
      const lifetime = new AbortController();
      try {
        const catchUp = new ServeCatchUp({
          client,
          commitStore: copy,
          state,
          copyDir: dir,
          namespace: "",
        });
        await catchUp.catchUp(lifetime.signal);
        await serveStore.compactHistory(Number.MAX_SAFE_INTEGER);
        const before = await copy.compactionPoint();

        const follower = new ServeCompactionFollower({
          client,
          commitStore: copy,
          copyDir: dir,
          namespace: "",
          tryLockCopy: () => Promise.resolve(() => Promise.resolve()),
        });
        // each command's teardown follows once; a large base stages across several
        let after = before;
        for (let command = 0; command < 10 && after <= before; command++) {
          await follower.follow(
            FOLLOW_COMPACTION_BUDGET_MS,
            () => Number.MAX_SAFE_INTEGER,
          );
          after = await copy.compactionPoint();
        }
        assert(
          after > before,
          `the copy's point moved past ${before} (now ${after})`,
        );
      } finally {
        lifetime.abort();
        clearServeUnreachableLatches();
        client.close();
        state.close();
        await copy.close();
        await removeTempDir(dir);
      }
    });
  },
});
