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
import type { FollowerGate } from "../src/serve/follower_requests.ts";
import { DatastoreLockLeases } from "../src/serve/datastore_locks.ts";
import type {
  PersistedLease,
  PersistedLeaseStore,
} from "../src/domain/datastore_v3/persisted_lease.ts";
import {
  call,
  modelKey,
  withServer,
  writer,
} from "./serve_datastore_api_harness.ts";

const LEADER = {
  instanceId: "leader-1",
  fence: 4,
  address: "http://10.0.0.7:9090",
  since: "2026-10-28T12:00:00.000Z",
};

function leaderGate(confirmed: () => boolean): FollowerGate {
  return {
    role: "leader",
    leader: () => LEADER,
    isStale: () => false,
    leadUnconfirmed: () => !confirmed(),
  };
}

/** runs `afterward` once a grant or renewal is made, before its reply is sent */
class LeasesThen extends DatastoreLockLeases {
  afterward: (() => void) | undefined;

  override async acquire(
    request: Parameters<DatastoreLockLeases["acquire"]>[0],
  ): ReturnType<DatastoreLockLeases["acquire"]> {
    const outcome = await super.acquire(request);
    this.afterward?.();
    return outcome;
  }

  override async renew(
    ...args: Parameters<DatastoreLockLeases["renew"]>
  ): ReturnType<DatastoreLockLeases["renew"]> {
    const renewed = await super.renew(...args);
    this.afterward?.();
    return renewed;
  }
}

Deno.test({
  name:
    "datastore API: a lock granted while the leader's lease went unconfirmed is released and refused as not the leader, and a second member asking then is refused at entry",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let leases: LeasesThen | undefined;
    await withServer(
      writer(),
      async (server) => {
        let confirmed = true;
        server.ctx.followerGate = leaderGate(() => confirmed);
        leases!.afterward = () => confirmed = false;
        const lockKey = modelKey(server);
        const granted = await call(server, "POST", "locks", "alice-token", {
          lockKey,
          fenced: true,
        });
        assertEquals(granted.status, 503, JSON.stringify(granted.json));
        assertEquals(granted.json.code, "serve_not_leader");
        assertEquals(granted.json.inFlight, undefined);
        assertEquals(server.locks.size, 0, "the grant was undone");

        leases!.afterward = undefined;
        const second = await call(server, "POST", "locks", "bob-token", {
          lockKey,
          fenced: true,
        });
        assertEquals(second.status, 503);
        assertEquals(second.json.code, "serve_not_leader");
        assertEquals(server.locks.size, 0);

        confirmed = true;
        const again = await call(server, "POST", "locks", "alice-token", {
          lockKey,
          fenced: true,
        });
        assertEquals(again.status, 201, JSON.stringify(again.json));
      },
      undefined,
      {
        locks: (createLock) => leases = new LeasesThen({ createLock }),
      },
    );
  },
});

Deno.test({
  name:
    "datastore API: a lock renewed while the leader's lease went unconfirmed is refused as not the leader, and renews again once the lead is confirmed",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let leases: LeasesThen | undefined;
    await withServer(
      writer(),
      async (server) => {
        let confirmed = true;
        server.ctx.followerGate = leaderGate(() => confirmed);
        const taken = await call(server, "POST", "locks", "alice-token", {
          lockKey: modelKey(server),
          fenced: true,
        });
        assertEquals(taken.status, 201, JSON.stringify(taken.json));
        const leaseId = taken.json.leaseId as string;

        leases!.afterward = () => confirmed = false;
        const renewed = await call(
          server,
          "PUT",
          `locks/${leaseId}`,
          "alice-token",
          { ttlMs: 30_000 },
        );
        assertEquals(renewed.status, 503, JSON.stringify(renewed.json));
        assertEquals(renewed.json.code, "serve_not_leader");
        assertEquals(renewed.json.inFlight, undefined);

        leases!.afterward = undefined;
        confirmed = true;
        const again = await call(
          server,
          "PUT",
          `locks/${leaseId}`,
          "alice-token",
          { ttlMs: 30_000 },
        );
        assertEquals(again.status, 200, JSON.stringify(again.json));
        assert(server.locks.lease("user:caller", leaseId) !== undefined);
      },
      undefined,
      {
        locks: (createLock) => leases = new LeasesThen({ createLock }),
      },
    );
  },
});

/** the control plane's kept leases, shared by an old leader and the next */
function keptLeases(): PersistedLeaseStore & {
  readonly records: Map<string, PersistedLease>;
} {
  const records = new Map<string, PersistedLease>();
  return {
    records,
    save: (_fence, lease) => {
      records.set(lease.lockKey, lease);
      return Promise.resolve();
    },
    remove: (_fence, lockKey) => {
      records.delete(lockKey);
      return Promise.resolve();
    },
    adopt: () =>
      Promise.resolve([...records.values()].filter((lease) => !lease.pending)),
  };
}

Deno.test({
  name:
    "datastore API: a held lease granted while the leader's lease went unconfirmed is answered and kept, and the next leader that adopted it renews it for the caller",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const store = keptLeases();
    let oldLeases: LeasesThen | undefined;
    let nextLeases: DatastoreLockLeases | undefined;
    await withServer(
      writer(),
      async (old) => {
        await withServer(
          writer(),
          async (next) => {
            await oldLeases!.adopt();
            let confirmed = true;
            old.ctx.followerGate = leaderGate(() => confirmed);
            oldLeases!.afterward = () => confirmed = false;
            const lockKey = modelKey(old);
            const granted = await call(old, "POST", "locks", "alice-token", {
              lockKey,
              fenced: true,
              holdMs: 3_600_000,
            });
            assertEquals(granted.status, 201, JSON.stringify(granted.json));
            const leaseId = granted.json.leaseId as string;
            assert(old.locks.lease("user:caller", leaseId) !== undefined);
            assertEquals(store.records.get(lockKey)?.leaseId, leaseId);

            await nextLeases!.adopt();
            const renewed = await call(
              next,
              "PUT",
              `locks/${leaseId}`,
              "alice-token",
              {},
            );
            assertEquals(renewed.status, 200, JSON.stringify(renewed.json));
            assertEquals(renewed.json.leaseId, leaseId);
          },
          undefined,
          {
            locks: (createLock) =>
              nextLeases = new DatastoreLockLeases({
                createLock,
                persistence: { store, leaderFence: () => 2 },
              }),
          },
        );
      },
      undefined,
      {
        locks: (createLock) =>
          oldLeases = new LeasesThen({
            createLock,
            persistence: { store, leaderFence: () => 1 },
          }),
      },
    );
  },
});
