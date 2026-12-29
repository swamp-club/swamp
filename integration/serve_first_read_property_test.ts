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
import fc from "fast-check";
import {
  modelPartition,
  savePut,
} from "../src/domain/datastore_v3/v3_test_helpers.ts";
import { ServeCatchUp } from "../src/infrastructure/datastore_v3/serve_catch_up.ts";
import { ServeUpstreamState } from "../src/infrastructure/datastore_v3/serve_upstream_state.ts";
import {
  FakeServe,
  removeTempDir,
  serveStamped,
} from "../src/infrastructure/datastore_v3/serve_upstream_test_helpers.ts";
import { SqliteCommitStore } from "../src/infrastructure/datastore_v3/sqlite_commit_store.ts";

const MODEL = modelPartition();

Deno.test("ServeCatchUp.catchUpPartition (property): pages serve ends early give the copy exactly the readable commits, wherever they end and whatever is hidden", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.boolean(), { minLength: 1, maxLength: 25 }),
      fc.array(fc.integer({ min: 1, max: 6 }), { minLength: 1, maxLength: 8 }),
      async (hidden, sizes) => {
        const dir = await Deno.makeTempDir({ prefix: "swamp-first-read-" });
        const store = SqliteCommitStore.open(join(dir, "commits.db"), {
          follower: true,
        });
        const state = ServeUpstreamState.open(join(dir, "serve_upstream.db"));
        try {
          const serve = new FakeServe();
          for (const [i, hide] of hidden.entries()) {
            serve.land(
              serveStamped(i + 1, [await savePut(`m${i + 1}`, 1)], MODEL),
              { hidden: hide },
            );
          }
          serve.boundedPageCommits = (after) => sizes[after % sizes.length];
          const signal = new AbortController().signal;
          const head = await new ServeCatchUp({
            client: serve,
            commitStore: store,
            state,
            copyDir: dir,
            namespace: "",
          }).catchUpPartition("", MODEL, signal);

          assertEquals(head, hidden.length);
          assertEquals(
            (await store.readPartition("", MODEL, 1, 100)).map((change) =>
              change.commit.seq
            ),
            hidden.flatMap((hide, i) => hide ? [] : [i + 1]),
          );
        } finally {
          state.close();
          await store.close();
          await removeTempDir(dir);
        }
      },
    ),
    { numRuns: 40 },
  );
});
