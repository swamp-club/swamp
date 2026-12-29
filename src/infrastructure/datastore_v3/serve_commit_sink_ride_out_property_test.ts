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
import fc from "fast-check";
import { ServeNotLeaderError } from "../../domain/datastore_v3/serve_leader.ts";
import {
  modelCommit,
  modelPartition,
  savePut,
} from "../../domain/datastore_v3/v3_test_helpers.ts";
import { ServeCatchUp } from "./serve_catch_up.ts";
import {
  clearServeUnreachableLatches,
  noteServeAnswered,
} from "./serve_datastore_client.ts";
import { createServeCommitSink } from "./serve_commit_sink.ts";
import {
  CachedServeStorage,
  ServeChunkStorage,
} from "./serve_datastore_storage.ts";
import {
  ServeCommitMayLandError,
  ServeUnreachableError,
} from "./serve_upstream_errors.ts";
import { ServeUpstreamState } from "./serve_upstream_state.ts";
import {
  commandMayHaveLanded,
  resetCommandLandedForTesting,
} from "./command_landed.ts";
import {
  FakeServe,
  type PostFault,
  removeTempDir,
} from "./serve_upstream_test_helpers.ts";
import { SqliteCommitOutbox } from "./sqlite_commit_outbox.ts";
import { SqliteCommitStore } from "./sqlite_commit_store.ts";

const MODEL = modelPartition();
const NO_SYNC = {
  syncFile: () => Promise.resolve(),
  syncDirectory: () => Promise.resolve(),
};

/** the failures a serve takeover gives a send, some after it landed */
const NEVER: PostFault = { kind: "never" };

const takeoverFault: fc.Arbitrary<PostFault> = fc.constantFrom<PostFault>(
  { kind: "maybe" },
  NEVER,
  { kind: "not-leader", inFlight: false },
  { kind: "not-leader", inFlight: true },
  { kind: "may-land" },
);

Deno.test("createServeCommitSink: under any takeover's failures and budget, a commit is applied at most once, succeeds only once applied, and never fails as unchanged once applied", async () => {
  let landedAfterRefusal = 0;
  await fc.assert(
    fc.asyncProperty(
      fc.array(takeoverFault, { maxLength: 10 }),
      fc.integer({ min: 0, max: 30_000 }),
      async (faults, budgetMs) => {
        clearServeUnreachableLatches();
        resetCommandLandedForTesting();
        const dir = await Deno.makeTempDir({ prefix: "swamp-ride-out-" });
        const store = SqliteCommitStore.open(join(dir, "commits.db"), {
          follower: true,
        });
        const state = ServeUpstreamState.open(join(dir, "serve_upstream.db"));
        const outbox = new SqliteCommitOutbox(join(dir, "outbox.db"));
        const serve = new FakeServe();
        noteServeAnswered(serve.baseUrl);
        const lifetime = new AbortController();
        let at = 0;
        try {
          const catchUp = new ServeCatchUp({
            client: serve,
            commitStore: store,
            state,
            copyDir: dir,
            namespace: "",
          });
          const sink = createServeCommitSink({
            client: serve,
            commitStore: store,
            catchUp,
            chunkCache: new CachedServeStorage(
              join(dir, "datastore"),
              new ServeChunkStorage(serve),
              NO_SYNC,
            ),
            outbox,
            signal: () => lifetime.signal,
            takeoverRideOut: {
              budgetMs,
              now: () => at,
              delay: (ms) => {
                at += ms;
                return Promise.resolve();
              },
            },
          });
          serve.postFaults.push(...faults);
          const commit = modelCommit(1, [await savePut("a", 1)]);
          let failure: unknown;
          let landedSeq: number | undefined;
          try {
            landedSeq = (await sink.append(commit)).seq;
            if (faults.includes(NEVER)) landedAfterRefusal++;
          } catch (error) {
            failure = error;
          }
          const applied = serve.head(MODEL);
          assert(applied <= 1, `applied ${applied} times`);
          if (failure === undefined) {
            assertEquals(applied, 1);
            assertEquals(landedSeq, 1);
          } else {
            assert(
              failure instanceof ServeNotLeaderError ||
                failure instanceof ServeUnreachableError ||
                failure instanceof ServeCommitMayLandError,
              `unexpected ${failure}`,
            );
            if (applied === 1) {
              assert(
                commandMayHaveLanded(),
                "a commit serve applied is reported as may have landed",
              );
            }
          }
        } finally {
          lifetime.abort();
          state.close();
          await outbox.close();
          await store.close();
          await removeTempDir(dir);
          clearServeUnreachableLatches();
        }
      },
    ),
    { numRuns: 120 },
  );
  assert(landedAfterRefusal > 0, "some runs waited out a refused connection");
});
