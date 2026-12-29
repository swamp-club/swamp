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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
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
import {
  ControlPlaneCommandLeaseTtlStore,
  ControlPlaneLeaseStore,
} from "../src/infrastructure/datastore_v3/control_plane_lease_store.ts";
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
import {
  heldServeLeaseOf,
  shortestServeLeaseLeftMs,
} from "../src/infrastructure/datastore_v3/serve_lease_registry.ts";
import { ServeUnreachableError } from "../src/infrastructure/datastore_v3/serve_upstream_errors.ts";
import { ServeLock } from "../src/infrastructure/datastore_v3/serve_lock.ts";
import { removeTempDir } from "../src/infrastructure/datastore_v3/serve_upstream_test_helpers.ts";
import { ServeUpstreamState } from "../src/infrastructure/datastore_v3/serve_upstream_state.ts";
import { SqliteCommitOutbox } from "../src/infrastructure/datastore_v3/sqlite_commit_outbox.ts";
import { SqliteCommitStore } from "../src/infrastructure/datastore_v3/sqlite_commit_store.ts";
import {
  DatastoreLockLeases,
  lockKeyOf,
  type LockTarget,
  type TryLock,
} from "../src/serve/datastore_locks.ts";
import {
  call,
  modelKey,
  type Server,
  withServer,
  writer,
} from "./serve_datastore_api_harness.ts";

// renewed every 2 s, so a leader is gone for a renewal and back well before
// the holder's own deadline
const TTL_MS = 6_000;

const NO_SYNC = {
  syncFile: () => Promise.resolve(),
  syncDirectory: () => Promise.resolve(),
};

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

/** the serve nodes of one team: one leads at a time, behind one address */
class Team {
  readonly shared = controlPlane();
  readonly blocked = new Set<string>();
  up = true;
  #fence = 0;
  #lost = false;
  #current: DatastoreLockLeases | undefined;
  #createLock: ((target: LockTarget) => Promise<TryLock>) | undefined;

  /** the leases of whichever node leads, for the one server in the test */
  readonly leases = (
    createLock: (target: LockTarget) => Promise<TryLock>,
  ): DatastoreLockLeases => {
    this.#createLock = createLock;
    this.#current = this.#node("a");
    return new Proxy({} as DatastoreLockLeases, {
      get: (_target, name) => {
        const leader = this.#current!;
        const value = Reflect.get(leader, name, leader);
        return typeof value === "function" ? value.bind(leader) : value;
      },
    });
  };

  get leader(): DatastoreLockLeases {
    return this.#current!;
  }

  /** its lead is gone before it stops */
  loseLead(): void {
    this.#lost = true;
  }

  async stop(): Promise<void> {
    this.up = false;
    this.leader.stop();
    await this.leader.dispose();
  }

  async lead(node: string, takeover: boolean): Promise<void> {
    this.#lost = false;
    this.#current = this.#node(node);
    await this.leader.adopt({ takeover });
    this.up = true;
  }

  #node(name: string): DatastoreLockLeases {
    const fence = ++this.#fence;
    const store = new ControlPlaneLeaseStore(this.shared);
    return new DatastoreLockLeases({
      createLock: async (target) => {
        const lock = await this.#createLock!(target);
        return {
          tryAcquire: () =>
            this.blocked.has(lockKeyOf(target))
              ? Promise.resolve(false)
              : lock.tryAcquire(),
          release: () => lock.release(),
        };
      },
      minTtlMs: 1_000,
      retryIntervalMs: 5,
      adoptRetryMs: 10,
      persistence: {
        store,
        leaderFence: () => fence,
        handover: { store, leads: () => !this.#lost },
      },
      takeoverGrace: {
        store: new ControlPlaneCommandLeaseTtlStore(this.shared),
        leads: () => !this.#lost,
        address: `https://serve-${name}:9090`,
      },
    });
  }
}

interface Member {
  readonly dir: string;
  readonly client: ServeDatastoreClient;
  readonly lock: ServeLock;
  readonly lost: Error[];
  readonly forgotten: string[];
  /** requests a gap refused, by method */
  readonly refused: string[];
}

// low, so port 0 never hands it to another process; fetch blocks port 1
const REFUSED_PORT = 2;

async function withMember(
  team: Team,
  server: Server,
  fn: (member: Member) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-handover-it-" });
  const refused: string[] = [];
  const lost: Error[] = [];
  const forgotten: string[] = [];
  const client = new ServeDatastoreClient({
    baseUrl: new URL(server.url).origin,
    token: "alice-token",
    fetch: (input, init) => {
      if (team.up) return fetch(input, init);
      refused.push(init?.method ?? "GET");
      return fetch(`http://127.0.0.1:${REFUSED_PORT}/`);
    },
  });
  const lock = new ServeLock({
    client: () => client,
    lockKey: modelKey(server),
    ttlMs: TTL_MS,
    maxWaitMs: 30_000,
    retryIntervalMs: 5,
    root: dir,
    onLost: (error) => lost.push(error),
    commandLeases: {
      record: () => Promise.resolve(),
      forget: (leaseId) => {
        forgotten.push(leaseId);
        return Promise.resolve();
      },
      deadOn: () => Promise.resolve([]),
    },
  });
  try {
    await fn({ dir, client, lock, lost, forgotten, refused });
  } finally {
    team.up = true;
    await lock.release();
    clearServeUnreachableLatches();
    client.close();
    await removeTempDir(dir);
  }
}

async function commitUnderLease(member: Member): Promise<void> {
  const { dir, client } = member;
  const store = SqliteCommitStore.open(join(dir, "commits.db"), {
    follower: true,
  });
  const state = ServeUpstreamState.open(join(dir, "serve_upstream.db"));
  const outbox = new SqliteCommitOutbox(join(dir, "outbox.db"));
  const lifetime = new AbortController();
  try {
    const cache = new CachedServeStorage(
      join(dir, "datastore"),
      new ServeChunkStorage(client),
      NO_SYNC,
    );
    const sink = createServeCommitSink({
      client,
      commitStore: store,
      catchUp: new ServeCatchUp({
        client,
        commitStore: store,
        state,
        copyDir: dir,
        namespace: "",
      }),
      chunkCache: cache,
      outbox,
      signal: () => lifetime.signal,
      leaseOf: (partition) => heldServeLeaseOf(dir, partition),
      leaseLeftMs: () => shortestServeLeaseLeftMs(dir),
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
        content: new TextEncoder().encode("written across the restart"),
      },
    });
    await uow.commit();
    const page = await client.partitionCommits(
      modelPartition(),
      0,
      lifetime.signal,
    );
    assertEquals(page.head, 1);
  } finally {
    lifetime.abort();
    state.close();
    await outbox.close();
    await store.close();
  }
}

function handoverTest(
  name: string,
  fn: (team: Team, server: Server) => Promise<void>,
): void {
  Deno.test({
    name: `serve run lease handover: ${name}`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      const team = new Team();
      await withServer(
        writer(),
        async (server) => {
          await team.leader.adopt();
          await fn(team, server);
        },
        undefined,
        { locks: team.leases },
      );
    },
  });
}

for (
  const [name, node, takeover] of [
    ["a restart at the same address", "a", false],
    ["a takeover by another node", "b", true],
  ] as const
) {
  handoverTest(
    `a member's run keeps its lease over ${name}, its commit lands, and its release frees the lock`,
    async (team, server) => {
      await withMember(team, server, async (member) => {
        await member.lock.acquire();
        const before = member.lock.lease;
        assert(before?.fence !== undefined);
        await team.stop();
        await waitFor(
          () => member.refused.filter((method) => method === "PUT").length >= 2,
          "renewals the gap refused",
        );
        await team.lead(node, takeover);
        const adopted = team.leader.lease("user:caller", before.leaseId)?.view
          .expiresAt;
        assert(adopted !== undefined, "the lease was adopted");
        await waitFor(
          () => member.lock.lease?.expiresAt !== before.expiresAt,
          "a renewal at the new leader",
        );
        assertEquals(member.lost, []);
        assertEquals(member.lock.lease?.leaseId, before.leaseId);
        assertEquals(member.lock.lease?.fence, before.fence);
        await commitUnderLease(member);
        await member.lock.release();
        assertEquals(member.forgotten, [before.leaseId]);
        assertEquals(team.leader.size, 0);
      });
    },
  );
}

handoverTest(
  "a save made while a single serve restarts waits for it and lands once under the same lease (swamp-club#6230)",
  async (team, server) => {
    await withMember(team, server, async (member) => {
      await member.lock.acquire();
      const before = member.lock.lease;
      await team.stop();
      const saving = commitUnderLease(member);
      const refusedTwice = () =>
        member.refused.filter((method) => method === "POST").length >= 2;
      // raced, so a save that fails here fails this test, not the whole file
      await Promise.race([
        saving,
        waitFor(refusedTwice, "saves the gap refused"),
      ]);
      assert(refusedTwice(), "the save ended before the gap refused it twice");
      await team.lead("a", false);
      await saving;
      assertEquals(member.lost, []);
      assertEquals(member.lock.lease?.leaseId, before?.leaseId);
      await member.lock.release();
      assertEquals(team.leader.size, 0);
    });
  },
);

handoverTest(
  "a save whose serve stays down past its lease ends as unreachable, before the lease lapses",
  async (team, server) => {
    await withMember(team, server, async (member) => {
      await member.lock.acquire();
      await team.stop();
      const error = await assertRejects(
        () => commitUnderLease(member),
        ServeUnreachableError,
      );
      assertEquals(error.sent, "never");
      assertEquals(error.code, "datastore_v3_serve_unreachable");
      assertEquals(member.lost, []);
      assert(member.refused.filter((method) => method === "POST").length >= 2);
    });
  },
);

handoverTest(
  "a release sent while no node leads reaches the next leader, so the lock is free there",
  async (team, server) => {
    await withMember(team, server, async (member) => {
      await member.lock.acquire();
      await team.stop();
      const releasing = member.lock.release();
      await waitFor(
        () => member.refused.includes("DELETE"),
        "a release the gap refused",
      );
      assertEquals(member.forgotten, []);
      await team.lead("b", true);
      await releasing;
      assertEquals(member.forgotten.length, 1);
      assertEquals(team.leader.size, 0);
    });
  },
);

handoverTest(
  "a node that lost its lead hands nothing over, so its member's work is cancelled",
  async (team, server) => {
    await withMember(team, server, async (member) => {
      await member.lock.acquire();
      team.loseLead();
      await team.stop();
      await team.lead("b", true);
      assertEquals(team.leader.size, 0);
      await waitFor(() => member.lost.length === 1, "the lapse");
    });
  },
);

handoverTest(
  "a cancelled lock request waits until its handed-over lease is settled, then releases it",
  async (team, server) => {
    const requestId = crypto.randomUUID();
    const lockKey = modelKey(server);
    const taken = await call(server, "POST", "locks", "alice-token", {
      lockKey,
      ttlMs: 60_000,
      fenced: true,
      requestId,
    });
    assertEquals(taken.status, 201, JSON.stringify(taken.json));
    await team.stop();
    team.blocked.add(lockKey);
    await team.lead("b", true);
    const cancel = () =>
      call(server, "DELETE", `locks/requests/${requestId}`, "alice-token");
    const early = await cancel();
    assertEquals(early.status, 503);
    assertEquals(early.json.code, SERVE_NOT_LEADER_CODE);
    team.blocked.delete(lockKey);
    await waitFor(() => !team.leader.adopting, "the lease adopted");
    const settled = await cancel();
    assertEquals(settled.status, 200);
    assertEquals(settled.json.released, true);
    assertEquals(team.leader.size, 0);
  },
);
