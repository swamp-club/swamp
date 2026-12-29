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
import {
  dataKey,
  modelIntent,
  modelPartition,
} from "../src/domain/datastore_v3/v3_test_helpers.ts";
import { SERVE_NOT_LEADER_CODE } from "../src/domain/datastore_v3/serve_leader.ts";
import {
  contextHook,
  unitOptions,
} from "../src/infrastructure/datastore_v3/commit_log_test_helpers.ts";
import { createCommitLogUnitOfWork } from "../src/infrastructure/datastore_v3/commit_log_unit_of_work.ts";
import { ServeCatchUp } from "../src/infrastructure/datastore_v3/serve_catch_up.ts";
import { createServeCommitSink } from "../src/infrastructure/datastore_v3/serve_commit_sink.ts";
import {
  clearServeUnreachableLatches,
  ServeDatastoreClient,
} from "../src/infrastructure/datastore_v3/serve_datastore_client.ts";
import {
  CachedServeStorage,
  ServeChunkStorage,
} from "../src/infrastructure/datastore_v3/serve_datastore_storage.ts";
import { removeTempDir } from "../src/infrastructure/datastore_v3/serve_upstream_test_helpers.ts";
import { ServeUpstreamState } from "../src/infrastructure/datastore_v3/serve_upstream_state.ts";
import { SqliteCommitOutbox } from "../src/infrastructure/datastore_v3/sqlite_commit_outbox.ts";
import { SqliteCommitStore } from "../src/infrastructure/datastore_v3/sqlite_commit_store.ts";
import { modelKey, withServer, writer } from "./serve_datastore_api_harness.ts";

const NO_SYNC = {
  syncFile: () => Promise.resolve(),
  syncDirectory: () => Promise.resolve(),
};

function notLeader(inFlight: boolean): Response {
  return Response.json({
    code: SERVE_NOT_LEADER_CODE,
    message: "This swamp serve node does not lead the datastore",
    ...(inFlight ? { inFlight: true } : {}),
  }, { status: 503 });
}

Deno.test({
  name:
    "serve takeover: a member's commit refused before a takeover and lost after serve applied it rides the takeover out and is in serve's log once",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(writer(), async (server) => {
      const origin = new URL(server.url).origin;
      let commitPosts = 0;
      const client = new ServeDatastoreClient({
        baseUrl: origin,
        token: "alice-token",
        // a follower in the takeover refuses first, then forwards the commit
        // to the new leader and loses the leader before relaying its reply
        fetch: async (input, init) => {
          const url = new URL(input instanceof Request ? input.url : input);
          if (
            (init?.method ?? "GET") !== "POST" ||
            !url.pathname.endsWith("/commits")
          ) {
            return await fetch(input, init);
          }
          commitPosts++;
          if (commitPosts === 1) return notLeader(false);
          const reply = await fetch(input, init);
          if (commitPosts === 2) {
            await reply.body?.cancel();
            return notLeader(true);
          }
          return reply;
        },
      });
      const dir = await Deno.makeTempDir({ prefix: "swamp-ride-out-it-" });
      const store = SqliteCommitStore.open(join(dir, "commits.db"), {
        follower: true,
      });
      const state = ServeUpstreamState.open(join(dir, "serve_upstream.db"));
      const outbox = new SqliteCommitOutbox(join(dir, "outbox.db"));
      const lifetime = new AbortController();
      try {
        const catchUp = new ServeCatchUp({
          client,
          commitStore: store,
          state,
          copyDir: dir,
          namespace: "",
        });
        const cache = new CachedServeStorage(
          join(dir, "datastore"),
          new ServeChunkStorage(client),
          NO_SYNC,
        );
        const sink = createServeCommitSink({
          client,
          commitStore: store,
          catchUp,
          chunkCache: cache,
          outbox,
          signal: () => lifetime.signal,
          // real sends, without the real backoff's seconds
          takeoverRideOut: {
            delay: (ms) => new Promise((done) => setTimeout(done, ms / 100)),
          },
        });
        const uow = createCommitLogUnitOfWork(
          contextHook(),
          unitOptions(sink, cache),
        );
        await uow.stageOp({
          partition: modelPartition(),
          put: {
            intent: modelIntent({ kind: "data.save", name: "out", version: 1 }),
            key: dataKey("out", 1),
            content: new TextEncoder().encode("written during a takeover"),
          },
        });
        await uow.commit();

        assertEquals(commitPosts, 3);
        const page = await client.partitionCommits(
          modelPartition(),
          0,
          lifetime.signal,
        );
        assertEquals(page.head, 1, "serve's log holds the commit once");
        assertEquals(page.commits.length, 1);
        assertEquals(await outbox.hasEntries(), false);
      } finally {
        lifetime.abort();
        clearServeUnreachableLatches();
        client.close();
        state.close();
        await outbox.close();
        await store.close();
        await removeTempDir(dir);
      }
    });
  },
});

Deno.test({
  name:
    "serve takeover: a member's lock request granted while the follower lost the leader is cancelled, asked for again, and serve holds only the lease the member got",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(writer(), async (server) => {
      const origin = new URL(server.url).origin;
      let lockPosts = 0;
      const methods: string[] = [];
      const client = new ServeDatastoreClient({
        baseUrl: origin,
        token: "alice-token",
        fetch: async (input, init) => {
          const url = new URL(input instanceof Request ? input.url : input);
          const method = init?.method ?? "GET";
          if (url.pathname.includes("/locks")) methods.push(method);
          const reply = await fetch(input, init);
          if (method === "POST" && url.pathname.endsWith("/locks")) {
            lockPosts++;
            if (lockPosts === 1) {
              assertEquals(reply.status, 201);
              await reply.body?.cancel();
              return notLeader(true);
            }
          }
          return reply;
        },
        delay: () => Promise.resolve(),
      });
      try {
        const lockKey = modelKey(server);
        const reply = await client.acquireLock(
          lockKey,
          30_000,
          0,
          new AbortController().signal,
        );
        assertEquals(reply.acquired, true);
        assertEquals(methods, ["POST", "DELETE", "POST"]);
        const held = server.locks.list().filter((lease) =>
          lease.lockKey === lockKey
        );
        assertEquals(held.length, 1);
        if (!reply.acquired) throw new Error("not acquired");
        assertEquals(
          server.locks.lease("user:caller", reply.lease.leaseId)?.view.leaseId,
          reply.lease.leaseId,
        );
        await client.releaseLock(
          reply.lease.leaseId,
          new AbortController().signal,
        );
        assertEquals(server.locks.size, 0);
      } finally {
        clearServeUnreachableLatches();
        client.close();
      }
    });
  },
});
