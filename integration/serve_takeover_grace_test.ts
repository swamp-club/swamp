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
import { waitFor } from "@swamp-club/swamp-testing";
import {
  dataKey,
  modelIntent,
  modelPartition,
} from "../src/domain/datastore_v3/v3_test_helpers.ts";
import { SERVE_NOT_LEADER_CODE } from "../src/domain/datastore_v3/serve_leader.ts";
import {
  commandLeaseTtlKeyOf,
  parseCommandLeaseTtl,
  serializeCommandLeaseTtl,
  SWAMP_COMMAND_LEASE_TTL_MS,
} from "../src/domain/datastore_v3/takeover_grace.ts";
import {
  contextHook,
  unitOptions,
} from "../src/infrastructure/datastore_v3/commit_log_test_helpers.ts";
import { createCommitLogUnitOfWork } from "../src/infrastructure/datastore_v3/commit_log_unit_of_work.ts";
import { ControlPlaneCommandLeaseTtlStore } from "../src/infrastructure/datastore_v3/control_plane_lease_store.ts";
import { ServeCatchUp } from "../src/infrastructure/datastore_v3/serve_catch_up.ts";
import { createServeCommitSink } from "../src/infrastructure/datastore_v3/serve_commit_sink.ts";
import {
  clearServeUnreachableLatches,
  SERVE_DATASTORE_LOCK_GRACE_HEADER,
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
import { DatastoreLockLeases } from "../src/serve/datastore_locks.ts";
import {
  call,
  modelKey,
  withServer,
  writer,
} from "./serve_datastore_api_harness.ts";

const NO_SYNC = {
  syncFile: () => Promise.resolve(),
  syncDirectory: () => Promise.resolve(),
};

// the leader before granted command leases of this TTL at most
const EARLIER_TTL_MS = 1_500;

function controlPlane() {
  const records = new Map<string, Uint8Array>();
  return {
    records,
    put: (key: string, data: Uint8Array) => {
      records.set(key, data);
      return Promise.resolve();
    },
    get: (key: string) => Promise.resolve(records.get(key) ?? null),
    delete: (key: string) => {
      records.delete(key);
      return Promise.resolve();
    },
    list: (prefix: string) =>
      Promise.resolve(
        [...records.keys()].filter((key) => key.startsWith(prefix)).sort(),
      ),
  };
}

Deno.test({
  name:
    "serve takeover grace: a member asking for a lock in a new leader's grace is refused retryably, then gets the lock, and its commit lands",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const shared = controlPlane();
    shared.records.set(
      commandLeaseTtlKeyOf(1),
      serializeCommandLeaseTtl({ leaderFence: 1, ttlMs: EARLIER_TTL_MS }),
    );
    await withServer(
      writer(),
      async (server) => {
        await server.locks.adopt({ takeover: true });
        const grace = server.locks.takeoverGraceRemainingMs();
        assert(grace > 0 && grace <= EARLIER_TTL_MS, `grace ${grace}ms`);

        const origin = new URL(server.url).origin;
        const refusals: {
          retryAfter: string | null;
          graceMs: string | null;
        }[] = [];
        const client = new ServeDatastoreClient({
          baseUrl: origin,
          token: "alice-token",
          fetch: async (input, init) => {
            const reply = await fetch(input, init);
            const url = new URL(input instanceof Request ? input.url : input);
            if (
              (init?.method ?? "GET") === "POST" &&
              url.pathname.endsWith("/locks") && reply.status === 503
            ) {
              const body = await reply.clone().json();
              assertEquals(body.code, SERVE_NOT_LEADER_CODE);
              assertEquals(body.inFlight, undefined);
              refusals.push({
                retryAfter: reply.headers.get("retry-after"),
                graceMs: reply.headers.get(SERVE_DATASTORE_LOCK_GRACE_HEADER),
              });
            }
            return reply;
          },
        });
        const dir = await Deno.makeTempDir({ prefix: "swamp-grace-it-" });
        const store = SqliteCommitStore.open(join(dir, "commits.db"), {
          follower: true,
        });
        const state = ServeUpstreamState.open(join(dir, "serve_upstream.db"));
        const outbox = new SqliteCommitOutbox(join(dir, "outbox.db"));
        const lifetime = new AbortController();
        try {
          const reply = await client.acquireLock(
            modelKey(server),
            30_000,
            0,
            lifetime.signal,
          );
          assert(refusals.length >= 1, "the grace refused the lock first");
          assert(
            ["1", "2"].includes(refusals[0].retryAfter ?? ""),
            `Retry-After ${refusals[0].retryAfter}`,
          );
          const graceMs = Number(refusals[0].graceMs);
          assert(
            Number.isSafeInteger(graceMs) && graceMs > 0 &&
              graceMs <= EARLIER_TTL_MS,
            `grace header ${refusals[0].graceMs}`,
          );
          assert(refusals.length <= 2, `${refusals.length} refusals`);
          assertEquals(server.locks.takeoverGraceRemainingMs(), 0);
          assert(reply.acquired, JSON.stringify(reply));
          const lease = reply.lease;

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
          });
          const uow = createCommitLogUnitOfWork(
            contextHook(),
            unitOptions(sink, cache),
          );
          await uow.stageOp({
            partition: modelPartition(),
            put: {
              intent: modelIntent({
                kind: "data.save",
                name: "out",
                version: 1,
              }),
              key: dataKey("out", 1),
              content: new TextEncoder().encode("written after the grace"),
            },
          });
          await uow.commit();
          const page = await client.partitionCommits(
            modelPartition(),
            0,
            lifetime.signal,
          );
          assertEquals(page.head, 1);
          assertEquals(
            await client.releaseLock(lease.leaseId, lifetime.signal),
            true,
          );
          // this leader's record carries its grace and, its 30 s lease ended,
          // drops back to swamp's own TTL; the one before it went
          const ownTtl = () => {
            const own = shared.records.get(commandLeaseTtlKeyOf(2));
            return own === undefined
              ? undefined
              : parseCommandLeaseTtl(own)?.ttlMs;
          };
          await waitFor(
            () => ownTtl() === SWAMP_COMMAND_LEASE_TTL_MS,
            "the record lowered",
          );
          assertEquals(shared.records.has(commandLeaseTtlKeyOf(1)), false);
        } finally {
          lifetime.abort();
          clearServeUnreachableLatches();
          client.close();
          state.close();
          await outbox.close();
          await store.close();
          await removeTempDir(dir);
        }
      },
      undefined,
      {
        locks: (createLock) =>
          new DatastoreLockLeases({
            createLock,
            minTtlMs: 1_000,
            retryIntervalMs: 5,
            persistence: {
              store: {
                save: () => Promise.resolve(),
                remove: () => Promise.resolve(),
                adopt: () => Promise.resolve([]),
              },
              leaderFence: () => 2,
            },
            takeoverGrace: {
              store: new ControlPlaneCommandLeaseTtlStore(shared),
              leads: () => true,
              address: "https://serve-b:9090",
            },
          }),
      },
    );
  },
});

Deno.test({
  name:
    "serve takeover grace: a renewal its leader cannot record is refused retryably as not the leader, and the lease stays held",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const shared = controlPlane();
    await withServer(
      writer(),
      async (server) => {
        await server.locks.adopt({ takeover: true });
        const taken = await call(server, "POST", "locks", "alice-token", {
          lockKey: modelKey(server),
          ttlMs: 10_000,
        });
        assertEquals(taken.status, 201, JSON.stringify(taken.json));
        const leaseId = taken.json.leaseId as string;
        shared.put = () =>
          Promise.reject(new Error("control plane unreachable"));
        const refused = await call(
          server,
          "PUT",
          `locks/${leaseId}`,
          "alice-token",
          { ttlMs: 60_000 },
        );
        assertEquals(refused.status, 503, JSON.stringify(refused.json));
        assertEquals(refused.json.code, SERVE_NOT_LEADER_CODE);
        assertEquals(refused.json.inFlight, undefined);
        assertEquals(
          server.locks.lease("user:caller", leaseId)?.view.ttlMs,
          10_000,
        );
      },
      undefined,
      {
        locks: (createLock) =>
          new DatastoreLockLeases({
            createLock,
            minTtlMs: 1_000,
            retryIntervalMs: 5,
            persistence: {
              store: {
                save: () => Promise.resolve(),
                remove: () => Promise.resolve(),
                adopt: () => Promise.resolve([]),
              },
              leaderFence: () => 2,
            },
            takeoverGrace: {
              store: new ControlPlaneCommandLeaseTtlStore(shared),
              leads: () => true,
              address: "https://serve-b:9090",
            },
          }),
      },
    );
  },
});
