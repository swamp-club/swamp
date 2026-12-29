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

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { LockTimeoutError } from "../domain/datastore/distributed_lock.ts";
import { waitFor } from "@swamp-club/swamp-testing";
import {
  asTryLock,
  DatastoreLockLeases,
  type DatastoreLockLeasesOptions,
  LeaseRecordNotRemovedError,
  LOCK_REQUEST_MEMORY_MS,
  lockKeyOf,
  type LockTarget,
  lockTargetOfPartition,
  MAX_REMEMBERED_LOCK_REQUESTS_PER_PRINCIPAL,
  parseLockKey,
  type TryLock,
} from "./datastore_locks.ts";
import { partitionOf } from "../domain/datastore_v3/partition_key.ts";
import { ModelType } from "../domain/models/model_type.ts";
import { leaseLockKeyOfPartition } from "../infrastructure/datastore_v3/serve_lease_registry.ts";
import {
  ControlPlaneCommandLeaseTtlStore,
  ControlPlaneLeaseStore,
} from "../infrastructure/datastore_v3/control_plane_lease_store.ts";
import {
  COMMAND_LEASE_TTLS_PREFIX,
  commandLeaseTtlKeyOf,
  parseCommandLeaseTtl,
  serializeCommandLeaseTtl,
  SWAMP_COMMAND_LEASE_TTL_MS,
} from "../domain/datastore_v3/takeover_grace.ts";
import type { PersistedLease } from "../domain/datastore_v3/persisted_lease.ts";

const ID = "0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a01";
const RUN = "0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a02";

/**
 * Serve's own locks, in memory: a key is held by one lock instance at a
 * time, as a file lock is. `serveTakes` holds a key as serve's own work.
 */
function fakeLocks() {
  const held = new Map<string, object>();
  const releases: string[] = [];
  const createLock = (target: LockTarget): Promise<TryLock> => {
    const key = lockKeyOf(target);
    const self = {};
    return Promise.resolve({
      tryAcquire: () => {
        if (held.has(key)) return Promise.resolve(false);
        held.set(key, self);
        return Promise.resolve(true);
      },
      release: () => {
        if (held.get(key) === self) {
          held.delete(key);
          releases.push(key);
        }
        return Promise.resolve();
      },
    });
  };
  return {
    held,
    releases,
    createLock,
    serveTakes: (key: string) => held.set(key, { serve: true }),
  };
}

function leases(
  locks: ReturnType<typeof fakeLocks>,
  options: Partial<DatastoreLockLeasesOptions> = {},
): DatastoreLockLeases {
  return new DatastoreLockLeases({
    createLock: locks.createLock,
    minTtlMs: 10,
    retryIntervalMs: 5,
    ...options,
  });
}

const model: LockTarget = { kind: "model", modelType: "aws/ec2", modelId: ID };

function request(
  principal: string,
  overrides: Partial<{ ttlMs: number; waitMs: number; signal: AbortSignal }> =
    {},
) {
  return {
    principal,
    target: model,
    ttlMs: 60_000,
    waitMs: 0,
    signal: new AbortController().signal,
    ...overrides,
  };
}

Deno.test("parseLockKey: model and workflow-run keys parse to their canonical target", () => {
  assertEquals(parseLockKey(`data/aws/ec2/${ID}/.lock`), model);
  // The type is normalized and the id lowercased, so every spelling of one
  // behavior is one lock.
  assertEquals(
    parseLockKey(`data/AWS::EC2/${ID.toUpperCase()}/.lock`),
    model,
  );
  assertEquals(
    parseLockKey(`data/@hivemq/harvester-host/${ID}/.lock`),
    { kind: "model", modelType: "@hivemq/harvester-host", modelId: ID },
  );
  assertEquals(parseLockKey(`workflow-run-claims/${RUN}/.lock`), {
    kind: "workflow-run",
    runId: RUN,
  });
  assertEquals(lockKeyOf(model), `data/aws/ec2/${ID}/.lock`);
});

Deno.test("parseLockKey: anything else, and any key a path could escape with, is refused", () => {
  for (
    const key of [
      undefined,
      42,
      "",
      ".datastore.lock",
      `ns/data/aws/${ID}/.lock`,
      `data/aws/${ID}/lock`,
      `data/${ID}/.lock`,
      "data/aws/not-a-uuid/.lock",
      `data/a\\..\\..\\etc/${ID}/.lock`,
      `data/c:/x/${ID}/.lock`,
      `data/%2e%2e/${ID}/.lock`,
      `data/a\u0000b/${ID}/.lock`,
      `data/../../x/${ID}/.lock`,
      `workflow-run-claims/${RUN}/extra/.lock`,
      "workflow-run-claims/run-1/.lock",
      `data/${"a".repeat(600)}/${ID}/.lock`,
    ]
  ) {
    const parsed = parseLockKey(key);
    if (parsed !== undefined && parsed.kind === "model") {
      // ".." collapses to "/" in a normalized type: nothing escapes.
      assert(
        !lockKeyOf(parsed).split("/").includes(".."),
        `${key} escapes: ${lockKeyOf(parsed)}`,
      );
      continue;
    }
    assertEquals(parsed, undefined, String(key));
  }
});

Deno.test("DatastoreLockLeases.acquire: takes serve's lock, and a second caller is told another holds it, and who", async () => {
  const locks = fakeLocks();
  const subject = leases(locks);
  try {
    const first = await subject.acquire(request("user:alice"));
    assert(first.kind === "acquired");
    assertEquals(first.lease.lockKey, lockKeyOf(model));
    assert(locks.held.has(lockKeyOf(model)));
    const other = await subject.acquire(request("user:bob"));
    assert(other.kind === "held");
    assertEquals(other.heldBy, "other");
    assertEquals(other.holder?.principal, "user:alice");
    const own = await subject.acquire(request("user:alice"));
    assert(own.kind === "held");
    assertEquals(own.heldBy, "caller");
  } finally {
    await subject.dispose();
  }
});

Deno.test("DatastoreLockLeases.acquire: serve's own run holding the lock is reported as serve's", async () => {
  const locks = fakeLocks();
  locks.serveTakes(lockKeyOf(model));
  const subject = leases(locks);
  try {
    assertEquals(await subject.acquire(request("user:alice")), {
      kind: "held",
      heldBy: "serve",
    });
  } finally {
    await subject.dispose();
  }
});

Deno.test("DatastoreLockLeases.acquire: a waiting caller gets the lock once its holder releases", async () => {
  const locks = fakeLocks();
  const subject = leases(locks);
  try {
    const first = await subject.acquire(request("user:alice"));
    assert(first.kind === "acquired");
    const waiting = subject.acquire(request("user:bob", { waitMs: 5_000 }));
    assert(await subject.release("user:alice", first.lease.leaseId));
    const second = await waiting;
    assertEquals(second.kind, "acquired");
  } finally {
    await subject.dispose();
  }
});

Deno.test("DatastoreLockLeases.acquire: a lock taken for a caller that hung up is released again", async () => {
  const locks = fakeLocks();
  locks.serveTakes(lockKeyOf(model));
  const subject = leases(locks);
  try {
    const abort = new AbortController();
    const waiting = subject.acquire(
      request("user:alice", { waitMs: 5_000, signal: abort.signal }),
    );
    abort.abort();
    assertEquals((await waiting).kind, "held");
    assertEquals(subject.size, 0);
  } finally {
    await subject.dispose();
  }
});

Deno.test("DatastoreLockLeases: a lease not renewed within its TTL is released, and renewing it then fails", async () => {
  const locks = fakeLocks();
  const subject = leases(locks);
  try {
    const taken = await subject.acquire(request("user:alice", { ttlMs: 20 }));
    assert(taken.kind === "acquired");
    await waitFor(
      () => locks.releases.includes(lockKeyOf(model)),
      "the expired lease's release",
    );
    assertEquals(subject.size, 0);
    assertEquals(
      await subject.renew("user:alice", taken.lease.leaseId, 60_000),
      undefined,
    );
    assertEquals(
      await subject.release("user:alice", taken.lease.leaseId),
      false,
    );
    assertEquals(
      (await subject.acquire(request("user:bob"))).kind,
      "acquired",
    );
  } finally {
    await subject.dispose();
  }
});

Deno.test("DatastoreLockLeases.renew: extends the lease, and only for the principal holding it", async () => {
  const locks = fakeLocks();
  let now = 1_000_000;
  const subject = leases(locks, { now: () => now });
  try {
    const taken = await subject.acquire(request("user:alice"));
    assert(taken.kind === "acquired");
    now += 30_000;
    assertEquals(
      await subject.renew("user:bob", taken.lease.leaseId, 60_000),
      undefined,
    );
    const renewed = await subject.renew(
      "user:alice",
      taken.lease.leaseId,
      90_000,
    );
    assert(typeof renewed === "object");
    assertEquals(renewed?.ttlMs, 90_000);
    assertEquals(renewed?.expiresAt, new Date(now + 90_000).toISOString());
    assertEquals(await subject.release("user:bob", taken.lease.leaseId), false);
    assert(locks.held.has(lockKeyOf(model)));
  } finally {
    await subject.dispose();
  }
});

Deno.test("DatastoreLockLeases.release: releases serve's lock once; a second release is false", async () => {
  const locks = fakeLocks();
  const subject = leases(locks);
  try {
    const taken = await subject.acquire(request("user:alice"));
    assert(taken.kind === "acquired");
    assert(await subject.release("user:alice", taken.lease.leaseId));
    assertEquals(locks.held.size, 0);
    assertEquals(
      await subject.release("user:alice", taken.lease.leaseId),
      false,
    );
  } finally {
    await subject.dispose();
  }
});

Deno.test("DatastoreLockLeases.acquire: a principal holds a bounded number of leases", async () => {
  const locks = fakeLocks();
  const subject = leases(locks, { maxLeasesPerPrincipal: 2 });
  try {
    const ids = [
      "0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a11",
      "0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a12",
      "0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a13",
    ];
    const outcomes = await Promise.all(ids.map((modelId) =>
      subject.acquire({
        ...request("user:alice"),
        target: { kind: "model", modelType: "aws/ec2", modelId },
      })
    ));
    assertEquals(
      outcomes.map((outcome) => outcome.kind).sort(),
      ["acquired", "acquired", "too-many"],
    );
    assertEquals(locks.held.size, 2);
    assertEquals(
      (await subject.acquire({
        ...request("user:bob"),
        target: { kind: "model", modelType: "aws/ec2", modelId: ids[2] },
      })).kind,
      "acquired",
    );
  } finally {
    await subject.dispose();
  }
});

Deno.test("DatastoreLockLeases.dispose: releases every lease and ends waiting acquires", async () => {
  const locks = fakeLocks();
  const subject = leases(locks);
  const taken = await subject.acquire(request("user:alice"));
  assert(taken.kind === "acquired");
  const waiting = subject.acquire(request("user:bob", { waitMs: 60_000 }));
  await subject.dispose();
  assertEquals((await waiting).kind, "held");
  assertEquals(locks.held.size, 0);
  assertEquals(subject.size, 0);
  assertEquals((await subject.acquire(request("user:carol"))).kind, "held");
  assertEquals(locks.held.size, 0);
});

Deno.test("DatastoreLockLeases.acquire: a fenced lease's fence is above the partition's lease fence and every fence issued for the key", async () => {
  const locks = fakeLocks();
  const subject = leases(locks);
  try {
    const base = { leaseFence: 4, names: [{ name: "vpc", highWater: 9 }] };
    const first = await subject.acquire({
      ...request("user:alice"),
      fenced: () => Promise.resolve(base),
    });
    assert(first.kind === "acquired");
    assertEquals(first.lease.fence, 5);
    assertEquals(first.lease.floor, base.names);
    assertEquals(subject.fencedLeaseOn(model), {
      leaseId: first.lease.leaseId,
      principal: "user:alice",
      fence: 5,
    });
    // While it lives, a second lease on the key starts above it: the
    // partition's own fence has not seen 5 yet.
    assertEquals(
      (await subject.acquire({
        ...request("user:bob"),
        fenced: () => Promise.resolve(base),
      })).kind,
      "held",
    );
    assert(await subject.release("user:alice", first.lease.leaseId));
    assertEquals(subject.fencedLeaseOn(model), undefined);
    // Once it ends, the next lease starts from the partition's fence: an
    // unused fence may come back, under another lease id serve checks.
    const second = await subject.acquire({
      ...request("user:bob"),
      fenced: () => Promise.resolve({ ...base, leaseFence: 5 }),
    });
    assert(second.kind === "acquired");
    assertEquals(second.lease.fence, 6);
    assert(second.lease.leaseId !== first.lease.leaseId);
  } finally {
    await subject.dispose();
  }
});

Deno.test("DatastoreLockLeases.acquire: an unfenced lease carries no fence and covers nothing", async () => {
  const locks = fakeLocks();
  const subject = leases(locks);
  try {
    const acquired = await subject.acquire(request("user:alice"));
    assert(acquired.kind === "acquired");
    assertEquals(acquired.lease.fence, undefined);
    assertEquals(acquired.lease.floor, undefined);
    assertEquals(subject.fencedLeaseOn(model), undefined);
  } finally {
    await subject.dispose();
  }
});

Deno.test("DatastoreLockLeases.acquire: a fence read that fails releases the lock and takes no lease", async () => {
  const locks = fakeLocks();
  const subject = leases(locks);
  try {
    let failed = false;
    try {
      await subject.acquire({
        ...request("user:alice"),
        fenced: () => Promise.reject(new Error("store unreadable")),
      });
    } catch {
      failed = true;
    }
    assert(failed);
    assertEquals(locks.held.has(lockKeyOf(model)), false);
    assertEquals(subject.size, 0);
  } finally {
    await subject.dispose();
  }
});

Deno.test("lockTargetOfPartition: a behavior's partition is its model lock's, a run's its claim's, and nothing else is covered", () => {
  assertEquals(
    lockTargetOfPartition(
      partitionOf({ kind: "model", type: ModelType.create("aws/ec2"), id: ID }),
    ),
    model,
  );
  assertEquals(
    lockTargetOfPartition(
      partitionOf({ kind: "run", workflowId: ID, runId: RUN }),
    ),
    { kind: "workflow-run", runId: RUN },
  );
  assertEquals(
    lockTargetOfPartition(partitionOf({ kind: "lockfile" })),
    undefined,
  );
  assertEquals(
    lockKeyOf(
      lockTargetOfPartition(
        partitionOf({
          kind: "model",
          type: ModelType.create("aws/ec2"),
          id: ID,
        }),
      )!,
    ),
    "data/aws/ec2/" + ID + "/.lock",
  );
});

Deno.test("lockTargetOfPartition: serve's lock key for a partition is the one a checkout names its lease by", () => {
  for (
    const partition of [
      partitionOf({
        kind: "model",
        type: ModelType.create("@Scope/My-Type"),
        id: ID.toUpperCase(),
      }),
      partitionOf({ kind: "run", workflowId: ID, runId: RUN }),
    ]
  ) {
    assertEquals(
      leaseLockKeyOfPartition(partition),
      lockKeyOf(lockTargetOfPartition(partition)!),
    );
  }
});

Deno.test("asTryLock: refuses a lock that cannot be tried without waiting", () => {
  assertThrows(() => asTryLock({ release: () => Promise.resolve() }));
  const lock = {
    tryAcquire: () => Promise.resolve(true),
    release: () => Promise.resolve(),
  };
  assertEquals(asTryLock(lock), lock);
});

Deno.test("DatastoreLockLeases.acquire: a caller that hangs up while the fence is read takes no lease, and the lock is released", async () => {
  const locks = fakeLocks();
  const subject = leases(locks);
  try {
    const hangUp = new AbortController();
    const outcome = await subject.acquire({
      ...request("user:alice", { signal: hangUp.signal }),
      fenced: () => {
        hangUp.abort();
        return Promise.resolve({ leaseFence: undefined, names: [] });
      },
    });
    assertEquals(outcome.kind, "held");
    assertEquals(subject.size, 0);
    assertEquals(locks.held.has(lockKeyOf(model)), false);
  } finally {
    await subject.dispose();
  }
});

function memoryControlPlane() {
  const records = new Map<string, Uint8Array>();
  const store = {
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
  return store;
}

function node(
  shared: ReturnType<typeof memoryControlPlane>,
  leaderFence: () => number | undefined,
  options: Partial<DatastoreLockLeasesOptions> = {},
) {
  const locks = fakeLocks();
  const subject = leases(locks, {
    persistence: { store: new ControlPlaneLeaseStore(shared), leaderFence },
    ...options,
  });
  return { locks, subject };
}

function explicit(principal: string, holdMs = 3_600_000) {
  return {
    ...request(principal, { ttlMs: holdMs }),
    holdMs,
    fenced: () => Promise.resolve({ leaseFence: undefined, names: [] }),
  };
}

Deno.test("DatastoreLockLeases: an explicit lease survives a takeover, and its holder renews it at the new leader", async () => {
  const shared = memoryControlPlane();
  const first = node(shared, () => 1);
  const second = node(shared, () => 2);
  try {
    await first.subject.adopt();
    const taken = await first.subject.acquire(explicit("user:alice"));
    assert(taken.kind === "acquired");
    const command = await first.subject.acquire({
      ...request("user:bob"),
      target: { kind: "model", modelType: "aws/ec2", modelId: RUN },
    });
    assert(command.kind === "acquired");

    assert(second.subject.adopting);
    await second.subject.adopt();
    assertEquals(second.subject.adopting, false);
    assertEquals(second.subject.fencedLeaseOn(model), {
      leaseId: taken.lease.leaseId,
      principal: "user:alice",
      fence: taken.lease.fence,
    });
    assertEquals(second.subject.size, 1);
    assert(second.locks.held.has(lockKeyOf(model)));
    const renewed = await second.subject.renew(
      "user:alice",
      taken.lease.leaseId,
      3_600_000,
    );
    assert(typeof renewed === "object");
    assertEquals(renewed?.leaseId, taken.lease.leaseId);
    const refused = await second.subject.acquire(explicit("user:bob"));
    assert(refused.kind === "held");
    assertEquals(refused.heldBy, "other");
    assertEquals(refused.holder?.principal, "user:alice");
  } finally {
    await first.subject.dispose();
    await second.subject.dispose();
  }
});

Deno.test("DatastoreLockLeases: the deposed leader's shutdown after a takeover leaves its successor's leases kept", async () => {
  const shared = memoryControlPlane();
  const first = node(shared, () => 1);
  const second = node(shared, () => 2);
  const third = node(shared, () => 3);
  try {
    await first.subject.adopt();
    const taken = await first.subject.acquire(explicit("user:alice"));
    assert(taken.kind === "acquired");
    await second.subject.adopt();
    await first.subject.dispose();
    assert(
      [...shared.records.keys()].some((key) => key.startsWith("leases/2/")),
    );
    await second.subject.dispose();
    await third.subject.adopt();
    assertEquals(
      third.subject.fencedLeaseOn(model)?.leaseId,
      taken.lease.leaseId,
    );
  } finally {
    await third.subject.dispose();
  }
});

Deno.test("DatastoreLockLeases: a deposed leader's late write lands in a prefix no later leader reads", async () => {
  const shared = memoryControlPlane();
  const first = node(shared, () => 1);
  const second = node(shared, () => 2);
  const third = node(shared, () => 3);
  try {
    await first.subject.adopt();
    await second.subject.adopt();
    // The deposed leader has not noticed, and grants a lease it records
    // under its own fence.
    const late = await first.subject.acquire(explicit("user:mallory"));
    assert(late.kind === "acquired");
    assert(
      [...shared.records.keys()].some((key) => key.startsWith("leases/1/")),
    );
    await third.subject.adopt();
    assertEquals(third.subject.fencedLeaseOn(model), undefined);
    assertEquals(third.subject.size, 0);
    assertEquals(
      [...shared.records.keys()].filter((key) => key.startsWith("leases/1/")),
      [],
    );
  } finally {
    await first.subject.dispose();
    await second.subject.dispose();
    await third.subject.dispose();
  }
});

Deno.test("DatastoreLockLeases: a restarted leader adopts the leases it kept before it stopped", async () => {
  const shared = memoryControlPlane();
  const before = node(shared, () => 4);
  await before.subject.adopt();
  const taken = await before.subject.acquire(explicit("user:alice"));
  assert(taken.kind === "acquired");
  await before.subject.dispose();
  // The same node again, at the fence it holds after the restart, whether
  // the writer lease kept its fence or took a new one.
  for (const fence of [4, 5]) {
    const after = node(shared, () => fence);
    try {
      await after.subject.adopt();
      assertEquals(
        after.subject.fencedLeaseOn(model)?.leaseId,
        taken.lease.leaseId,
      );
    } finally {
      await after.subject.dispose();
    }
  }
});

Deno.test("DatastoreLockLeases.adopt: an expired lease, or one a later fence superseded, is not adopted and its record goes", async () => {
  const shared = memoryControlPlane();
  let now = 1_000_000_000_000;
  const first = node(shared, () => 1, { now: () => now });
  await first.subject.adopt();
  const taken = await first.subject.acquire(explicit("user:alice", 60_000));
  assert(taken.kind === "acquired");
  const other: LockTarget = {
    kind: "model",
    modelType: "aws/ec2",
    modelId: RUN,
  };
  const second = await first.subject.acquire({
    ...explicit("user:bob", 3_600_000),
    target: other,
  });
  assert(second.kind === "acquired");
  await first.subject.dispose();

  // Past the first lease's hold and the skew allowed between clocks.
  now += 60_000 + 10_001;
  const next = node(shared, () => 2, { now: () => now });
  try {
    await next.subject.adopt({
      leaseFenceOf: (target) =>
        Promise.resolve(
          target.kind === "model" && target.modelId === RUN ? 99 : undefined,
        ),
    });
    assertEquals(next.subject.size, 0);
    assertEquals(
      [...shared.records.keys()].filter((key) => key !== "leases/2/complete"),
      [],
    );
  } finally {
    await next.subject.dispose();
  }
});

Deno.test("DatastoreLockLeases: an explicit lease the leader cannot record is not granted", async () => {
  const shared = memoryControlPlane();
  const locks = fakeLocks();
  const subject = leases(locks, {
    persistence: {
      store: {
        save: () => Promise.reject(new Error("control plane unreachable")),
        remove: () => Promise.resolve(),
        adopt: () => Promise.resolve([]),
      },
      leaderFence: () => 1,
    },
  });
  try {
    await subject.adopt();
    assertEquals(
      (await subject.acquire(explicit("user:alice"))).kind,
      "not-kept",
    );
    assertEquals(subject.size, 0);
    assertEquals(locks.held.has(lockKeyOf(model)), false);
    assertEquals(
      (await subject.acquire(request("user:alice"))).kind,
      "acquired",
    );
    assertEquals(shared.records.size, 0);
  } finally {
    await subject.dispose();
  }
});

Deno.test("DatastoreLockLeases.forceRelease: ends the lease whoever holds it, and forgets its record", async () => {
  const shared = memoryControlPlane();
  const leader = node(shared, () => 1);
  try {
    await leader.subject.adopt();
    const taken = await leader.subject.acquire(explicit("user:alice"));
    assert(taken.kind === "acquired");
    assertEquals(await leader.subject.forceRelease(model), {
      principal: "user:alice",
    });
    assertEquals(leader.subject.fencedLeaseOn(model), undefined);
    assertEquals(
      await leader.subject.renew("user:alice", taken.lease.leaseId, 60_000),
      undefined,
    );
    assertEquals(
      [...shared.records.keys()].filter((key) => key !== "leases/1/complete"),
      [],
    );
    assertEquals(await leader.subject.forceRelease(model), undefined);
  } finally {
    await leader.subject.dispose();
  }
});

Deno.test("DatastoreLockLeases.adopt: a control plane that cannot be read keeps lease requests waiting, and adoption is retried until it succeeds", async () => {
  const shared = memoryControlPlane();
  const first = node(shared, () => 1);
  let failures = 1;
  const flaky = {
    ...shared,
    list: (prefix: string) => {
      if (failures > 0) {
        failures--;
        return Promise.reject(new Error("control plane unreachable"));
      }
      return shared.list(prefix);
    },
  };
  const locks = fakeLocks();
  const second = leases(locks, {
    persistence: {
      store: new ControlPlaneLeaseStore(flaky),
      leaderFence: () => 2,
    },
    adoptRetryMs: 5,
  });
  try {
    await first.subject.adopt();
    const taken = await first.subject.acquire(explicit("user:alice"));
    assert(taken.kind === "acquired");

    await second.adopt();
    assertEquals(second.adopting, true);
    await waitFor(() => !second.adopting, "the kept leases adopted");
    assertEquals(second.fencedLeaseOn(model)?.leaseId, taken.lease.leaseId);
  } finally {
    await first.subject.dispose();
    await second.dispose();
  }
});

Deno.test("DatastoreLockLeases.adopt: a lease that fails to adopt keeps the gate shut and is adopted on a retry, its record kept", async () => {
  const shared = memoryControlPlane();
  const first = node(shared, () => 1);
  const locks = fakeLocks();
  let failures = 1;
  const second = leases(locks, {
    createLock: (target) => {
      if (failures > 0) {
        failures--;
        return Promise.reject(new Error("lock directory unreadable"));
      }
      return locks.createLock(target);
    },
    persistence: {
      store: new ControlPlaneLeaseStore(shared),
      leaderFence: () => 2,
    },
    adoptRetryMs: 5,
  });
  try {
    await first.subject.adopt();
    const taken = await first.subject.acquire(explicit("user:alice"));
    assert(taken.kind === "acquired");

    await second.adopt();
    assertEquals(second.adopting, true);
    await waitFor(() => !second.adopting, "the kept leases adopted");
    assertEquals(second.fencedLeaseOn(model)?.leaseId, taken.lease.leaseId);
    const third = node(shared, () => 3);
    try {
      await third.subject.adopt();
      assertEquals(
        third.subject.fencedLeaseOn(model)?.leaseId,
        taken.lease.leaseId,
      );
    } finally {
      await third.subject.dispose();
    }
  } finally {
    await first.subject.dispose();
    await second.dispose();
  }
});

Deno.test("DatastoreLockLeases.adopt: a live lease whose lock is still held at the takeover keeps its record and is adopted once the lock frees", async () => {
  const shared = memoryControlPlane();
  const first = node(shared, () => 1);
  const locks = fakeLocks();
  locks.serveTakes(lockKeyOf(model));
  const second = leases(locks, {
    maxWaitMs: 20,
    adoptRetryMs: 5,
    persistence: {
      store: new ControlPlaneLeaseStore(shared),
      leaderFence: () => 2,
    },
  });
  try {
    await first.subject.adopt();
    const taken = await first.subject.acquire(explicit("user:alice"));
    assert(taken.kind === "acquired");

    await second.adopt();
    assertEquals(second.adopting, true);
    assertEquals(second.fencedLeaseOn(model), undefined);
    const records = [...shared.records.keys()].filter((key) =>
      !key.endsWith("/complete")
    );
    assert(records.length > 0, "the live lease's record is kept");

    locks.held.delete(lockKeyOf(model));
    await waitFor(() => !second.adopting, "the kept lease adopted");
    assertEquals(second.fencedLeaseOn(model)?.leaseId, taken.lease.leaseId);
    const renewed = await second.renew(
      "user:alice",
      taken.lease.leaseId,
      3_600_000,
    );
    assert(typeof renewed === "object");
    assertEquals(renewed?.leaseId, taken.lease.leaseId);
  } finally {
    await first.subject.dispose();
    await second.dispose();
  }
});

Deno.test("DatastoreLockLeases.dispose: stops an adoption still retrying", async () => {
  const shared = memoryControlPlane();
  const failing = {
    ...shared,
    list: () => Promise.reject(new Error("control plane unreachable")),
  };
  const subject = leases(fakeLocks(), {
    persistence: {
      store: new ControlPlaneLeaseStore(failing),
      leaderFence: () => 1,
    },
    adoptRetryMs: 5,
  });
  await subject.adopt();
  assertEquals(subject.adopting, true);
  await subject.dispose();
  assertEquals(subject.adopting, true);
});

Deno.test("DatastoreLockLeases.acquire: an explicit lease refused because its record write failed is never adopted, though the write landed and its removal failed too", async () => {
  const shared = memoryControlPlane();
  const flaky = {
    ...shared,
    put: async (key: string, data: Uint8Array) => {
      await shared.put(key, data);
      throw new Error("timed out after the write");
    },
    delete: () => Promise.reject(new Error("control plane unreachable")),
  };
  const locks = fakeLocks();
  const first = leases(locks, {
    persistence: {
      store: new ControlPlaneLeaseStore(flaky),
      leaderFence: () => 1,
    },
  });
  const second = node(shared, () => 2);
  try {
    await shared.put("leases/1/complete", new TextEncoder().encode("now"));
    assertEquals(
      (await first.acquire(explicit("user:alice"))).kind,
      "not-kept",
    );
    assert(
      [...shared.records.keys()].some((key) =>
        key.startsWith("leases/1/") && key !== "leases/1/complete"
      ),
    );
    await second.subject.adopt();
    assertEquals(second.subject.fencedLeaseOn(model), undefined);
    assertEquals(second.locks.held.has(lockKeyOf(model)), false);
  } finally {
    await first.dispose();
    await second.subject.dispose();
  }
});

Deno.test("DatastoreLockLeases.forceRelease: a record that cannot be removed is reported, the lease still ends here, and a second force release removes it", async () => {
  const shared = memoryControlPlane();
  let failDeletes = true;
  const store = {
    ...shared,
    delete: (key: string) =>
      failDeletes
        ? Promise.reject(new Error("control plane unreachable"))
        : shared.delete(key),
  };
  const leader = leases(fakeLocks(), {
    persistence: {
      store: new ControlPlaneLeaseStore(store),
      leaderFence: () => 1,
    },
  });
  try {
    await leader.adopt();
    const taken = await leader.acquire(explicit("user:alice"));
    assert(taken.kind === "acquired");
    let refused: unknown;
    try {
      await leader.forceRelease(model);
    } catch (error) {
      refused = error;
    }
    assert(refused instanceof LeaseRecordNotRemovedError);
    assertEquals(leader.fencedLeaseOn(model), undefined);
    assert(
      [...shared.records.keys()].some((key) =>
        key.startsWith("leases/1/") && key !== "leases/1/complete"
      ),
    );
    failDeletes = false;
    assertEquals(await leader.forceRelease(model), undefined);
    assertEquals(
      [...shared.records.keys()].filter((key) => key !== "leases/1/complete"),
      [],
    );
  } finally {
    await leader.dispose();
  }
});

Deno.test("DatastoreLockLeases.dispose: a shutdown while a lease waits for its lock in adoption leaves its record for the next leader", async () => {
  const shared = memoryControlPlane();
  const first = node(shared, () => 1);
  const locks = fakeLocks();
  // Serve's own work holds the key, so the adoption waits for its lock.
  locks.serveTakes(lockKeyOf(model));
  let waiting = false;
  const second = leases(locks, {
    createLock: (target) => {
      waiting = true;
      return locks.createLock(target);
    },
    maxWaitMs: 60_000,
    persistence: {
      store: new ControlPlaneLeaseStore(shared),
      leaderFence: () => 2,
    },
  });
  try {
    await first.subject.adopt();
    const taken = await first.subject.acquire(explicit("user:alice"));
    assert(taken.kind === "acquired");
    const adopting = second.adopt();
    await waitFor(() => waiting, "the adoption waits for the lease's lock");
    await second.dispose();
    await adopting;
    const third = node(shared, () => 3);
    try {
      await third.subject.adopt();
      assertEquals(
        third.subject.fencedLeaseOn(model)?.leaseId,
        taken.lease.leaseId,
      );
    } finally {
      await third.subject.dispose();
    }
  } finally {
    await first.subject.dispose();
  }
});

Deno.test("DatastoreLockLeases.acquire: an explicit lease whose record cannot be confirmed is granted, and a takeover before its next renewal ends it", async () => {
  const shared = memoryControlPlane();
  let puts = 0;
  const store = {
    ...shared,
    put: (key: string, data: Uint8Array) =>
      ++puts === 2
        ? Promise.reject(new Error("control plane unreachable"))
        : shared.put(key, data),
  };
  const first = leases(fakeLocks(), {
    persistence: {
      store: new ControlPlaneLeaseStore(store),
      leaderFence: () => 1,
    },
  });
  const second = node(shared, () => 2);
  try {
    await shared.put("leases/1/complete", new TextEncoder().encode("now"));
    assertEquals(
      (await first.acquire(explicit("user:alice"))).kind,
      "acquired",
    );
    await second.subject.adopt();
    assertEquals(second.subject.fencedLeaseOn(model), undefined);
  } finally {
    await first.dispose();
    await second.subject.dispose();
  }
});

/**
 * A shared control plane whose next write can be held: `hold()` makes the
 * next put wait until the returned function is called.
 */
function holdableControlPlane() {
  const shared = memoryControlPlane();
  let gate: Promise<void> | undefined;
  let entered: (() => void) | undefined;
  const store = {
    ...shared,
    put: async (key: string, data: Uint8Array) => {
      const waiting = gate;
      gate = undefined;
      if (waiting !== undefined) {
        entered?.();
        await waiting;
      }
      await shared.put(key, data);
    },
  };
  return {
    shared,
    store,
    hold() {
      let release!: () => void;
      gate = new Promise((resolve) => (release = resolve));
      const started = new Promise<void>((resolve) => (entered = resolve));
      return { release, started };
    },
  };
}

function leaseRecords(shared: ReturnType<typeof memoryControlPlane>) {
  return [...shared.records.keys()].filter((key) =>
    key.startsWith("leases/1/") && key !== "leases/1/complete"
  );
}

Deno.test("DatastoreLockLeases.renew: a renewal racing a forced release leaves no record and renews nothing", async () => {
  const plane = holdableControlPlane();
  const subject = leases(fakeLocks(), {
    persistence: {
      store: new ControlPlaneLeaseStore(plane.store),
      leaderFence: () => 1,
    },
  });
  try {
    await subject.adopt();
    const taken = await subject.acquire(explicit("user:alice"));
    assert(taken.kind === "acquired");
    assertEquals(leaseRecords(plane.shared).length, 1);
    const held = plane.hold();
    const renewing = subject.renew(
      "user:alice",
      taken.lease.leaseId,
      3_600_000,
    );
    await held.started;
    const releasing = subject.forceRelease(model);
    held.release();
    assertEquals(await renewing, undefined);
    assertEquals((await releasing)?.principal, "user:alice");
    assertEquals(leaseRecords(plane.shared), []);
  } finally {
    await subject.dispose();
  }
});

Deno.test("DatastoreLockLeases.acquire: a confirmation racing a forced release leaves no record and the lease is not granted", async () => {
  const plane = holdableControlPlane();
  const locks = fakeLocks();
  const subject = leases(locks, {
    persistence: {
      store: new ControlPlaneLeaseStore(plane.store),
      leaderFence: () => 1,
    },
  });
  try {
    await subject.adopt();
    let puts = 0;
    const store = plane.store;
    const put = store.put;
    let held: ReturnType<typeof plane.hold> | undefined;
    store.put = async (key: string, data: Uint8Array) => {
      const first = ++puts === 1;
      await put(key, data);
      if (first) held = plane.hold();
    };
    const acquiring = subject.acquire(explicit("user:alice"));
    await waitFor(() => held !== undefined, "the pending write landed");
    await held!.started;
    const releasing = subject.forceRelease(model);
    held!.release();
    assertEquals((await acquiring).kind, "not-kept");
    await releasing;
    assertEquals(leaseRecords(plane.shared), []);
    assertEquals(locks.held.has(lockKeyOf(model)), false);
  } finally {
    await subject.dispose();
  }
});

Deno.test("DatastoreLockLeases.adopt: each lead adopts afresh, so lease requests wait again in a process that led before", async () => {
  const shared = memoryControlPlane();
  let fence = 1;
  const { subject } = node(shared, () => fence);
  try {
    await subject.adopt();
    assertEquals(subject.adopting, false);
    fence = 2;
    const adopting = subject.adopt();
    assertEquals(subject.adopting, true);
    await adopting;
    assertEquals(subject.adopting, false);
  } finally {
    await subject.dispose();
  }
});

Deno.test("DatastoreLockLeases.whenAdopted: serve's own run waits for a kept lease on its key to be adopted, and only on that key (swamp-club#4195)", async () => {
  const shared = memoryControlPlane();
  const first = node(shared, () => 1);
  const locks = fakeLocks();
  locks.serveTakes(lockKeyOf(model));
  const second = leases(locks, {
    maxWaitMs: 20,
    adoptRetryMs: 5,
    persistence: {
      store: new ControlPlaneLeaseStore(shared),
      leaderFence: () => 2,
    },
  });
  const other = lockKeyOf({ ...model, modelId: RUN });
  try {
    await first.subject.adopt();
    const taken = await first.subject.acquire(explicit("user:alice"));
    assert(taken.kind === "acquired");
    await second.adopt();
    assertEquals(second.adoptionPending(lockKeyOf(model)), true);
    assertEquals(second.adoptionPending(other), false);
    await second.whenAdopted(other, 0);
    await assertRejects(
      () => second.whenAdopted(lockKeyOf(model), 10),
      LockTimeoutError,
    );
    const waiting = second.whenAdopted(lockKeyOf(model), 10_000);
    locks.held.delete(lockKeyOf(model));
    await waiting;
    assertEquals(second.adopting, false);
    assertEquals(second.fencedLeaseOn(model)?.leaseId, taken.lease.leaseId);
  } finally {
    await first.subject.dispose();
    await second.dispose();
  }
});

Deno.test("DatastoreLockLeases.whenAdopted: while the kept leases cannot even be read, every key waits (swamp-club#4195)", async () => {
  const shared = memoryControlPlane();
  const failing = {
    ...shared,
    list: () => Promise.reject(new Error("control plane unreachable")),
  };
  const subject = leases(fakeLocks(), {
    persistence: {
      store: new ControlPlaneLeaseStore(failing),
      leaderFence: () => 1,
    },
    adoptRetryMs: 5,
  });
  try {
    await subject.adopt();
    assertEquals(subject.adoptionPending(lockKeyOf(model)), true);
    await assertRejects(
      () => subject.whenAdopted(lockKeyOf(model), 10),
      LockTimeoutError,
    );
  } finally {
    await subject.dispose();
  }
});

Deno.test("DatastoreLockLeases.adoptionPendingFor: only a key whose kept lease is not adopted yet waits, and every key while the kept leases are unknown", async () => {
  const shared = memoryControlPlane();
  const first = node(shared, () => 1);
  const second = node(shared, () => 2, { maxWaitMs: 10, adoptRetryMs: 5 });
  const other: LockTarget = {
    kind: "model",
    modelType: "aws/ec2",
    modelId: RUN,
  };
  try {
    assertEquals(second.subject.adoptionPendingFor(other), true);
    assertEquals(second.subject.adoptionPendingFor(undefined), true);
    assertEquals(second.subject.leaseAdoptionPending("any"), true);

    await first.subject.adopt();
    const taken = await first.subject.acquire(explicit("user:alice"));
    assert(taken.kind === "acquired");
    second.locks.serveTakes(lockKeyOf(model));
    await second.subject.adopt();
    assert(second.subject.adopting);

    assertEquals(second.subject.adoptionPendingFor(model), true);
    assertEquals(second.subject.adoptionPendingFor(other), false);
    assertEquals(second.subject.adoptionPendingFor(undefined), false);
    assertEquals(
      second.subject.leaseAdoptionPending(taken.lease.leaseId),
      true,
    );
    const meanwhile = await second.subject.acquire({
      ...explicit("user:bob"),
      target: other,
    });
    assert(meanwhile.kind === "acquired");
    assertEquals(
      second.subject.leaseAdoptionPending(meanwhile.lease.leaseId),
      false,
    );

    second.locks.held.delete(lockKeyOf(model));
    await waitFor(() => !second.subject.adopting, "the kept lease adopted");
    assertEquals(second.subject.adoptionPendingFor(model), false);
    assertEquals(
      second.subject.leaseAdoptionPending(taken.lease.leaseId),
      false,
    );
    assertEquals(
      second.subject.fencedLeaseOn(other)?.leaseId,
      meanwhile.lease.leaseId,
    );
  } finally {
    await first.subject.dispose();
    await second.subject.dispose();
  }
});

Deno.test("lockTargetOfPartition: a partition's lock key is canonical, so it matches the key a kept lease is adopted under", () => {
  for (
    const partition of [
      partitionOf({
        kind: "model",
        type: ModelType.create("AWS::EC2"),
        id: ID.toUpperCase(),
      }),
      partitionOf({ kind: "run", workflowId: ID, runId: RUN.toUpperCase() }),
    ]
  ) {
    const key = lockKeyOf(lockTargetOfPartition(partition)!);
    const parsed = parseLockKey(key);
    assert(parsed !== undefined, key);
    assertEquals(lockKeyOf(parsed), key);
  }
});

Deno.test("DatastoreLockLeases.adopt: a retry never holds back writes to a lease granted while adopting", async () => {
  const locks = fakeLocks();
  const other: LockTarget = {
    kind: "model",
    modelType: "aws/ec2",
    modelId: RUN,
  };
  // The kept lease comes first, so a retry reaches the lease granted
  // meanwhile only after waiting on its lock.
  const records: PersistedLease[] = [{
    leaseId: crypto.randomUUID(),
    lockKey: lockKeyOf(model),
    principal: "user:alice",
    fence: 1,
    holdMs: 3_600_000,
    remainingMs: 3_600_000,
    recordedAt: new Date().toISOString(),
    leaderFence: 1,
  }];
  let adopts = 0;
  let triedSinceRetry = 0;
  const subject = leases(locks, {
    createLock: async (target) => {
      const lock = await locks.createLock(target);
      return {
        tryAcquire: () => {
          if (adopts >= 2 && lockKeyOf(target) === lockKeyOf(model)) {
            triedSinceRetry++;
          }
          return lock.tryAcquire();
        },
        release: () => lock.release(),
      };
    },
    persistence: {
      store: {
        save: (_fence, lease) => {
          const at = records.findIndex((r) => r.lockKey === lease.lockKey);
          if (at === -1) records.push(lease);
          else records[at] = lease;
          return Promise.resolve();
        },
        remove: (_fence, lockKey) => {
          const at = records.findIndex((r) => r.lockKey === lockKey);
          if (at !== -1) records.splice(at, 1);
          return Promise.resolve();
        },
        adopt: () => {
          adopts++;
          return Promise.resolve(records.filter((r) => r.pending !== true));
        },
      },
      leaderFence: () => 2,
    },
    // Long enough that the assertions below run while a retry still waits
    // on the kept lease, before it reaches the one granted meanwhile.
    maxWaitMs: 300,
    adoptRetryMs: 5,
  });
  locks.serveTakes(lockKeyOf(model));
  const first = subject.adopt();
  try {
    await waitFor(() => subject.adoptionPendingFor(other) === false, "known");
    const meanwhile = await subject.acquire({
      ...explicit("user:bob"),
      target: other,
    });
    assert(meanwhile.kind === "acquired");
    await waitFor(
      () => adopts >= 2 && triedSinceRetry > 0,
      "a retry waits on the kept lease's lock",
    );
    assertEquals(subject.adoptionPendingFor(other), false);
    assertEquals(subject.leaseAdoptionPending(meanwhile.lease.leaseId), false);
    assertEquals(subject.adoptionPendingFor(model), true);
    assertEquals(subject.leaseAdoptionPending(records[0].leaseId), true);
    assertEquals(subject.leaseAdoptionPending(crypto.randomUUID()), false);
  } finally {
    await subject.dispose();
    await first;
  }
});

Deno.test("DatastoreLockLeases.acquire: a held lock names its holder, whether the lease is explicit, and when it ends", async () => {
  const locks = fakeLocks();
  const subject = leases(locks);
  try {
    const held = await subject.acquire(explicit("user:boss"));
    assert(held.kind === "acquired");
    const refused = await subject.acquire(request("user:m2"));
    assert(refused.kind === "held");
    assertEquals(refused.heldBy, "other");
    assertEquals(refused.holder?.principal, "user:boss");
    assertEquals(refused.holder?.explicit, true);
    assertEquals(refused.holder?.expiresAt, held.lease.expiresAt);
  } finally {
    await subject.dispose();
  }
});

Deno.test("DatastoreLockLeases.acquire: an explicit lease that outlasts the caller's budget is answered at once, not waited out", async () => {
  const locks = fakeLocks();
  const subject = leases(locks);
  try {
    assert((await subject.acquire(explicit("user:boss"))).kind === "acquired");
    // a wait this long would time the test out were it waited
    const refused = await subject.acquire({
      ...request("user:m2", { waitMs: 600_000 }),
      budgetMs: 60_000,
    });
    assert(refused.kind === "held");
    assertEquals(refused.holder?.explicit, true);
  } finally {
    await subject.dispose();
  }
});

Deno.test("DatastoreLockLeases.acquire: a renewing run lease is waited for, whatever the budget, so its release is caught", async () => {
  const locks = fakeLocks();
  const subject = leases(locks);
  try {
    const run = await subject.acquire(request("user:alice"));
    assert(run.kind === "acquired");
    const waiting = subject.acquire({
      ...request("user:bob", { waitMs: 600_000 }),
      budgetMs: 1,
    });
    await subject.release("user:alice", run.lease.leaseId);
    assertEquals((await waiting).kind, "acquired");
  } finally {
    await subject.dispose();
  }
});

Deno.test("DatastoreLockLeases.acquire: serve's own lock names no principal", async () => {
  const locks = fakeLocks();
  const subject = leases(locks);
  try {
    locks.serveTakes(lockKeyOf(model));
    const refused = await subject.acquire(request("user:bob"));
    assert(refused.kind === "held");
    assertEquals(refused.heldBy, "serve");
    assertEquals(refused.holder, undefined);
  } finally {
    await subject.dispose();
  }
});

Deno.test("DatastoreLockLeases.cancelRequest: a lease granted for a request its caller gave up on is released, so the lock is free for the next acquire", async () => {
  const locks = fakeLocks();
  const subject = leases(locks);
  try {
    const granted = await subject.acquire({
      ...request("user:alice"),
      requestId: "req-1",
    });
    assertEquals(granted.kind, "acquired");
    assertEquals(
      await subject.cancelRequest("user:alice", "req-1"),
      "released",
    );
    assertEquals(
      (await subject.acquire(request("user:bob"))).kind,
      "acquired",
    );
  } finally {
    await subject.dispose();
  }
});

Deno.test("DatastoreLockLeases.cancelRequest: a request cancelled before serve takes it is never granted, and nothing is held for it", async () => {
  const locks = fakeLocks();
  const subject = leases(locks);
  try {
    assertEquals(
      await subject.cancelRequest("user:alice", "req-2"),
      "cancelled",
    );
    assertEquals(
      (await subject.acquire({ ...request("user:alice"), requestId: "req-2" }))
        .kind,
      "held",
    );
    assertEquals(locks.held.size, 0);
    // another id, or the same id from another principal, is its own request
    assertEquals(
      (await subject.acquire({ ...request("user:bob"), requestId: "req-2" }))
        .kind,
      "acquired",
    );
  } finally {
    await subject.dispose();
  }
});

Deno.test("DatastoreLockLeases.cancelRequest: one principal cannot release another's lease by naming its request", async () => {
  const locks = fakeLocks();
  const subject = leases(locks);
  try {
    await subject.acquire({ ...request("user:alice"), requestId: "req-3" });
    assertEquals(await subject.cancelRequest("user:bob", "req-3"), "cancelled");
    assertEquals(
      (await subject.acquire(request("user:carol"))).kind,
      "held",
    );
  } finally {
    await subject.dispose();
  }
});

Deno.test("DatastoreLockLeases.cancelRequest: a cancel is forgotten once its memory has passed", async () => {
  let now = 1_000_000;
  const locks = fakeLocks();
  const subject = leases(locks, { now: () => now });
  try {
    await subject.cancelRequest("user:alice", "req-4");
    now += LOCK_REQUEST_MEMORY_MS + 1;
    assertEquals(
      (await subject.acquire({ ...request("user:alice"), requestId: "req-4" }))
        .kind,
      "acquired",
    );
  } finally {
    await subject.dispose();
  }
});

Deno.test("DatastoreLockLeases.cancelRequest: one principal's many cancels push out only its own oldest, never another's", async () => {
  const locks = fakeLocks();
  const subject = leases(locks);
  try {
    await subject.cancelRequest("user:alice", "kept");
    for (let i = 0; i <= MAX_REMEMBERED_LOCK_REQUESTS_PER_PRINCIPAL; i++) {
      await subject.cancelRequest("user:mallory", `flood-${i}`);
    }
    assertEquals(
      (await subject.acquire({ ...request("user:alice"), requestId: "kept" }))
        .kind,
      "held",
    );
    assertEquals(
      (await subject.acquire({
        ...request("user:mallory"),
        requestId: "flood-0",
      }))
        .kind,
      "acquired",
    );
  } finally {
    await subject.dispose();
  }
});

Deno.test("DatastoreLockLeases.acquire: waiters for a held lock are granted in arrival order", async () => {
  const locks = fakeLocks();
  // a long retry interval: each grant below comes from the release waking
  // the longest waiter, not from a poll
  const subject = leases(locks, { retryIntervalMs: 60_000 });
  const first = await subject.acquire(request("user:alice"));
  assert(first.kind === "acquired");
  const granted: string[] = [];
  const waiting = ["user:bob", "user:carol", "user:dave"].map((principal) =>
    subject.acquire(request(principal, { waitMs: 30_000 })).then(
      (outcome) => {
        granted.push(principal);
        return outcome;
      },
    )
  );
  await waitFor(
    () => subject.waitingForTesting(lockKeyOf(model)) === 3,
    "3 waiting",
  );
  let holder: { principal: string; leaseId: string } = {
    principal: "user:alice",
    leaseId: first.lease.leaseId,
  };
  for (const [turn, outcome] of waiting.entries()) {
    await subject.release(holder.principal, holder.leaseId);
    // bounded well inside the retry interval: only the release's wake can
    // grant it in time
    await waitFor(() => granted.length === turn + 1, `grant ${turn + 1}`);
    const next = await outcome;
    assert(next.kind === "acquired");
    holder = { principal: granted.at(-1)!, leaseId: next.lease.leaseId };
  }
  assertEquals(granted, ["user:bob", "user:carol", "user:dave"]);
  assertEquals(subject.waitingForTesting(lockKeyOf(model)), 0);
  await subject.release(holder.principal, holder.leaseId);
  await subject.dispose();
});

Deno.test("DatastoreLockLeases.acquire: a newcomer does not take a freed lock from a waiter", async () => {
  const locks = fakeLocks();
  const subject = leases(locks, { retryIntervalMs: 60_000 });
  const first = await subject.acquire(request("user:alice"));
  assert(first.kind === "acquired");
  const waiter = subject.acquire(request("user:bob", { waitMs: 30_000 }));
  await waitFor(
    () => subject.waitingForTesting(lockKeyOf(model)) === 1,
    "1 waiting",
  );
  const released = subject.release("user:alice", first.lease.leaseId);
  // arrives while bob is queued: refused at once rather than served first
  const newcomer = await subject.acquire(request("user:carol"));
  await released;
  const granted = await waiter;
  assertEquals(newcomer.kind, "held");
  assert(granted.kind === "acquired");
  await subject.release("user:bob", granted.lease.leaseId);
  await subject.dispose();
});

Deno.test("DatastoreLockLeases.acquire: a waiter that gives up hands its turn to the next", async () => {
  const locks = fakeLocks();
  const subject = leases(locks, { retryIntervalMs: 60_000 });
  const first = await subject.acquire(request("user:alice"));
  assert(first.kind === "acquired");
  const quitting = new AbortController();
  const gaveUp = subject.acquire(
    request("user:bob", { waitMs: 30_000, signal: quitting.signal }),
  );
  const next = subject.acquire(request("user:carol", { waitMs: 30_000 }));
  await waitFor(
    () => subject.waitingForTesting(lockKeyOf(model)) === 2,
    "2 waiting",
  );
  quitting.abort();
  assertEquals((await gaveUp).kind, "held");
  await subject.release("user:alice", first.lease.leaseId);
  const granted = await next;
  assert(granted.kind === "acquired");
  await subject.release("user:carol", granted.lease.leaseId);
  await subject.dispose();
});

Deno.test("DatastoreLockLeases.acquire: a waiter that takes the lock and gives it straight back wakes the next", async () => {
  const locks = fakeLocks();
  const subject = leases(locks, {
    retryIntervalMs: 60_000,
    maxLeasesPerPrincipal: 1,
  });
  const first = await subject.acquire(request("user:alice"));
  assert(first.kind === "acquired");
  const bob = subject.acquire(request("user:bob", { waitMs: 30_000 }));
  const carol = subject.acquire(request("user:carol", { waitMs: 30_000 }));
  await waitFor(
    () => subject.waitingForTesting(lockKeyOf(model)) === 2,
    "2 waiting",
  );
  // bob reaches the cap while waiting, so takes the lock only to refuse it
  const other = await subject.acquire({
    ...request("user:bob"),
    target: { kind: "workflow-run", runId: RUN },
  });
  assert(other.kind === "acquired");
  let granted = false;
  const carolGranted = carol.then((outcome) => {
    granted = true;
    return outcome;
  });
  await subject.release("user:alice", first.lease.leaseId);
  assertEquals((await bob).kind, "too-many");
  // bounded well inside the retry interval: only bob's hand-on wakes carol
  await waitFor(() => granted, "carol granted");
  const outcome = await carolGranted;
  assert(outcome.kind === "acquired");
  await subject.release("user:carol", outcome.lease.leaseId);
  await subject.release("user:bob", other.lease.leaseId);
  await subject.dispose();
});

Deno.test("DatastoreLockLeases.acquire: a lease that ends while the longest waiter is trying the lock is not missed", async () => {
  const gate = () => {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => open = resolve);
    return { open, opened };
  };
  const releaseHeld = gate();
  const tryHeld = gate();
  let held = false;
  let tries = 0;
  let releases = 0;
  const createLock = (): Promise<TryLock> =>
    Promise.resolve({
      tryAcquire: async () => {
        if (!held) {
          held = true;
          return true;
        }
        tries++;
        if (tries === 1) await tryHeld.opened;
        return false;
      },
      release: async () => {
        if (++releases === 1) await releaseHeld.opened;
        held = false;
      },
    });
  const subject = new DatastoreLockLeases({
    createLock,
    minTtlMs: 10,
    retryIntervalMs: 1_000,
  });
  const alice = await subject.acquire(request("user:alice"));
  assert(alice.kind === "acquired");
  const bob = subject.acquire(request("user:bob", { waitMs: 30_000 }));
  await waitFor(
    () => subject.waitingForTesting(lockKeyOf(model)) === 1,
    "bob waiting",
  );
  // alice's lease ends, but her lock is not free yet
  const released = subject.release("user:alice", alice.lease.leaseId);
  // bob's retry finds no lease and tries the lock, which is still held
  await waitFor(() => tries === 1, "bob trying");
  releaseHeld.open();
  await released;
  tryHeld.open();
  // only microtasks run here: a retry waiting on its timer cannot happen
  for (let turn = 0; turn < 100 && held === false; turn++) {
    await Promise.resolve();
  }
  assertEquals(held, true, "bob took the lock on the wake he missed");
  const outcome = await bob;
  assert(outcome.kind === "acquired");
  await subject.release("user:bob", outcome.lease.leaseId);
  await subject.dispose();
});

function graceNode(
  shared: ReturnType<typeof memoryControlPlane>,
  leaderFence: number,
  clock: { now: number },
  options: {
    leads?: () => boolean;
    ttls?: ReturnType<typeof memoryControlPlane>;
    address?: string;
  } = {},
) {
  return node(shared, () => leaderFence, {
    now: () => clock.now,
    takeoverGrace: {
      store: new ControlPlaneCommandLeaseTtlStore(options.ttls ?? shared),
      leads: options.leads ?? (() => true),
      address: options.address ?? `https://serve-${leaderFence}:9090`,
    },
  });
}

function recordedTtl(
  shared: ReturnType<typeof memoryControlPlane>,
  leaderFence: number,
) {
  const bytes = shared.records.get(commandLeaseTtlKeyOf(leaderFence));
  return bytes === undefined ? undefined : parseCommandLeaseTtl(bytes);
}

Deno.test("takeover grace: a leader after one that granted a command lease grants no lock until that lease could have ended", async () => {
  const shared = memoryControlPlane();
  const clock = { now: 1_000_000 };
  const first = graceNode(shared, 1, clock);
  const second = graceNode(shared, 2, clock);
  try {
    await first.subject.adopt();
    assertEquals(first.subject.takeoverGraceRemainingMs(), 0);
    assertEquals(
      (await first.subject.acquire(request("user:alice", { ttlMs: 30_000 })))
        .kind,
      "acquired",
    );
    assertEquals(recordedTtl(shared, 1)?.ttlMs, 30_000);

    clock.now += 40_000;
    await second.subject.adopt({ takeover: true });
    assertEquals(second.subject.takeoverGraceRemainingMs(), 30_000);
    // commits and lease renewals are not held by it
    assertEquals(second.subject.adopting, false);
    assertEquals(second.subject.adoptionPendingFor(model), false);
    await assertRejects(
      () => second.subject.whenAdopted(lockKeyOf(model), 0),
      LockTimeoutError,
    );
    assertEquals(recordedTtl(shared, 1), undefined);
    assertEquals(recordedTtl(shared, 2)?.ttlMs, 0);

    clock.now += 30_000;
    assertEquals(second.subject.takeoverGraceRemainingMs(), 0);
    await second.subject.whenAdopted(lockKeyOf(model), 0);
    assertEquals(
      (await second.subject.acquire(request("user:bob"))).kind,
      "acquired",
    );
  } finally {
    await first.subject.dispose();
    await second.subject.dispose();
  }
});

Deno.test("takeover grace: a leader after one that granted no command lease, or on a fresh datastore, waits for none", async () => {
  const shared = memoryControlPlane();
  const clock = { now: 1_000_000 };
  const first = graceNode(shared, 1, clock);
  const second = graceNode(shared, 2, clock);
  try {
    await first.subject.adopt();
    assertEquals(first.subject.takeoverGraceRemainingMs(), 0);
    await second.subject.adopt({ takeover: true });
    assertEquals(second.subject.takeoverGraceRemainingMs(), 0);
  } finally {
    await first.subject.dispose();
    await second.subject.dispose();
  }
});

Deno.test("takeover grace: a serve that led before TTLs were recorded makes the next leader wait the longest TTL", async () => {
  const shared = memoryControlPlane();
  shared.records.set(
    "leases/1/complete",
    new TextEncoder().encode(new Date().toISOString()),
  );
  const clock = { now: 1_000_000 };
  const { subject } = graceNode(shared, 2, clock);
  try {
    await subject.adopt({ takeover: true });
    assertEquals(subject.takeoverGraceRemainingMs(), 120_000);
  } finally {
    await subject.dispose();
  }
});

Deno.test("takeover grace: unreadable TTL records wait the longest TTL", async () => {
  const shared = memoryControlPlane();
  const ttls = {
    ...memoryControlPlane(),
    list: () => Promise.reject(new Error("control plane unreachable")),
  };
  const clock = { now: 1_000_000 };
  const { subject } = graceNode(shared, 2, clock, { ttls });
  try {
    await subject.adopt({ takeover: true });
    assertEquals(subject.takeoverGraceRemainingMs(), 120_000);
  } finally {
    await subject.dispose();
  }
});

Deno.test("takeover grace: a grace a leader was taken over in carries to the next leader", async () => {
  const shared = memoryControlPlane();
  const clock = { now: 1_000_000 };
  const first = graceNode(shared, 1, clock);
  const second = graceNode(shared, 2, clock);
  const third = graceNode(shared, 3, clock);
  try {
    await first.subject.adopt();
    await first.subject.acquire(request("user:alice", { ttlMs: 50_000 }));
    clock.now += 1_000;
    await second.subject.adopt({ takeover: true });
    clock.now += 1_000;
    await third.subject.adopt({ takeover: true });
    // the second leader's grace ends 50 s after it led, plus the skew between
    // its clock and this one's
    assertEquals(third.subject.takeoverGraceRemainingMs(), 49_000 + 10_000);
  } finally {
    await first.subject.dispose();
    await second.subject.dispose();
    await third.subject.dispose();
  }
});

Deno.test("takeover grace: a command lease whose TTL cannot be recorded is not granted, and its lock is released", async () => {
  const shared = memoryControlPlane();
  const ttls = memoryControlPlane();
  const clock = { now: 1_000_000 };
  const { locks, subject } = graceNode(shared, 1, clock, { ttls });
  try {
    await subject.adopt();
    ttls.put = () => Promise.reject(new Error("control plane unreachable"));
    assertEquals(
      (await subject.acquire(request("user:alice"))).kind,
      "not-leading",
    );
    assertEquals(locks.held.size, 0);
    assertEquals(subject.size, 0);
  } finally {
    await subject.dispose();
  }
});

Deno.test("takeover grace: a leader that may have been taken over while the caller waited grants no command lease", async () => {
  const shared = memoryControlPlane();
  const clock = { now: 1_000_000 };
  let leads = true;
  const { locks, subject } = graceNode(shared, 1, clock, {
    leads: () => leads,
  });
  try {
    await subject.adopt();
    leads = false;
    assertEquals(
      (await subject.acquire(request("user:alice"))).kind,
      "not-leading",
    );
    assertEquals(locks.held.size, 0);
    // an explicit lease is kept and adopted, so it is not refused here
    assertEquals(
      (await subject.acquire(explicit("user:alice"))).kind,
      "acquired",
    );
  } finally {
    await subject.dispose();
  }
});

Deno.test("takeover grace: a renewal to a longer TTL records it first; one that cannot is refused retryably and not extended", async () => {
  const shared = memoryControlPlane();
  const ttls = memoryControlPlane();
  const clock = { now: 1_000_000 };
  const { subject } = graceNode(shared, 1, clock, { ttls });
  try {
    await subject.adopt();
    const taken = await subject.acquire(
      request("user:alice", { ttlMs: 10_000 }),
    );
    assert(taken.kind === "acquired");
    const leaseId = taken.lease.leaseId;
    const renewed = await subject.renew("user:alice", leaseId, 40_000);
    assert(typeof renewed === "object");
    assertEquals(renewed.ttlMs, 40_000);
    assertEquals(recordedTtl(ttls, 1)?.ttlMs, 40_000);
    const before = subject.lease("user:alice", leaseId)?.view.expiresAt;
    ttls.put = () => Promise.reject(new Error("control plane unreachable"));
    clock.now += 1_000;
    assertEquals(
      await subject.renew("user:alice", leaseId, 60_000),
      "not-leading",
    );
    assertEquals(subject.lease("user:alice", leaseId)?.view.expiresAt, before);
  } finally {
    await subject.dispose();
  }
});

Deno.test("takeover grace: a serve no peer can reach, as a single node runs, waits for nothing and records nothing", async () => {
  const shared = memoryControlPlane();
  shared.records.set(
    "leases/1/complete",
    new TextEncoder().encode(new Date().toISOString()),
  );
  const { subject } = node(shared, () => 2);
  try {
    await subject.adopt();
    assertEquals(subject.takeoverGraceRemainingMs(), 0);
    assertEquals(
      (await subject.acquire(request("user:alice"))).kind,
      "acquired",
    );
    assertEquals(recordedTtl(shared, 2), undefined);
  } finally {
    await subject.dispose();
  }
});

Deno.test("takeover grace: a single serve node restarting, after a crash or not, waits for none of its own leases", async () => {
  const shared = memoryControlPlane();
  const clock = { now: 1_000_000 };
  const address = "https://serve-only:9090";
  const first = graceNode(shared, 2, clock, { address });
  const restarted = graceNode(shared, 3, clock, { address });
  const booted = graceNode(shared, 4, clock, { address });
  try {
    await first.subject.adopt();
    assertEquals(first.subject.takeoverGraceRemainingMs(), 0);
    assertEquals(
      (await first.subject.acquire(request("user:alice", { ttlMs: 30_000 })))
        .kind,
      "acquired",
    );
    await restarted.subject.adopt({ takeover: true });
    assertEquals(restarted.subject.takeoverGraceRemainingMs(), 0);
    await restarted.subject.acquire(request("user:alice", { ttlMs: 30_000 }));
    await booted.subject.adopt();
    assertEquals(booted.subject.takeoverGraceRemainingMs(), 0);
  } finally {
    await first.subject.dispose();
    await restarted.subject.dispose();
    await booted.subject.dispose();
  }
});

Deno.test("takeover grace: a renewal that waited on its TTL record renews nothing once the leader may have been taken over", async () => {
  const shared = memoryControlPlane();
  const ttls = memoryControlPlane();
  const clock = { now: 1_000_000 };
  let leads = true;
  const { subject } = graceNode(shared, 1, clock, {
    ttls,
    leads: () => leads,
  });
  try {
    await subject.adopt();
    const taken = await subject.acquire(
      request("user:alice", { ttlMs: 10_000 }),
    );
    assert(taken.kind === "acquired");
    const leaseId = taken.lease.leaseId;
    const before = subject.lease("user:alice", leaseId)?.view.expiresAt;
    ttls.put = () => {
      leads = false;
      clock.now += 5_000;
      return Promise.reject(new Error("control plane unreachable"));
    };
    assertEquals(
      await subject.renew("user:alice", leaseId, 40_000),
      "not-leading",
    );
    assertEquals(
      subject.lease("user:alice", leaseId)?.view.expiresAt,
      before,
    );
  } finally {
    await subject.dispose();
  }
});

Deno.test("takeover grace: a request already waiting when its leader leads again is not granted in the new grace", async () => {
  const shared = memoryControlPlane();
  shared.records.set(
    commandLeaseTtlKeyOf(1),
    serializeCommandLeaseTtl({
      leaderFence: 1,
      ttlMs: 30_000,
      address: "https://serve-other:9090",
    }),
  );
  const clock = { now: 1_000_000 };
  const { locks, subject } = graceNode(shared, 2, clock);
  try {
    await subject.adopt({ takeover: true });
    assert(subject.takeoverGraceRemainingMs() > 0);
    assertEquals(
      (await subject.acquire(request("user:alice"))).kind,
      "not-leading",
    );
    assertEquals(locks.held.size, 0);
  } finally {
    await subject.dispose();
  }
});

Deno.test("takeover grace: a grant is covered by a record under the fence current when it is granted, across a lead in between", async () => {
  const shared = memoryControlPlane();
  const ttls = memoryControlPlane();
  const clock = { now: 1_000_000 };
  let fence = 1;
  const locks = fakeLocks();
  const subject = leases(locks, {
    now: () => clock.now,
    persistence: {
      store: new ControlPlaneLeaseStore(shared),
      leaderFence: () => fence,
    },
    takeoverGrace: {
      store: new ControlPlaneCommandLeaseTtlStore(ttls),
      leads: () => true,
      address: "https://serve-a:9090",
    },
  });
  try {
    await subject.adopt();
    // hold the writes so two queue up behind one another across a lead
    const put = ttls.put;
    let release = () => {};
    const held = new Promise<void>((resolve) => release = resolve);
    ttls.put = async (key, data) => {
      await held;
      return await put(key, data);
    };
    const first = subject.acquire(request("user:alice", { ttlMs: 40_000 }));
    const second = subject.acquire({
      ...request("user:bob", { ttlMs: 50_000 }),
      target: { kind: "model", modelType: "aws/ec2", modelId: RUN },
    });
    await waitFor(() => locks.held.size === 2, "both locks taken");
    fence = 3;
    const lead = subject.adopt({ takeover: true });
    release();
    await lead;
    ttls.put = put;
    // written under fence 1 before the lead: not granted under fence 3
    assertEquals((await first).kind, "not-leading");
    assertEquals((await second).kind, "acquired");
    assertEquals(recordedTtl(ttls, 3)?.ttlMs, 50_000);
  } finally {
    await subject.dispose();
  }
});

Deno.test("takeover grace: a leader whose lease is retaken at a new fence records again, carrying its live leases, before it grants or renews", async () => {
  const shared = memoryControlPlane();
  const ttls = memoryControlPlane();
  const clock = { now: 1_000_000 };
  let fence = 1;
  const locks = fakeLocks();
  const subject = leases(locks, {
    now: () => clock.now,
    persistence: {
      store: new ControlPlaneLeaseStore(shared),
      leaderFence: () => fence,
    },
    takeoverGrace: {
      store: new ControlPlaneCommandLeaseTtlStore(ttls),
      leads: () => true,
      address: "https://serve-a:9090",
    },
  });
  try {
    await subject.adopt();
    const taken = await subject.acquire(
      request("user:alice", { ttlMs: 50_000 }),
    );
    assert(taken.kind === "acquired");
    // retaken in place: no adopt, no new lead
    fence = 2;
    assertEquals(recordedTtl(ttls, 2), undefined);
    const renewed = await subject.renew(
      "user:alice",
      taken.lease.leaseId,
      10_000,
    );
    assert(typeof renewed === "object");
    assertEquals(recordedTtl(ttls, 2)?.ttlMs, 50_000);
    fence = 4;
    assertEquals(
      (await subject.acquire({
        ...request("user:bob", { ttlMs: 20_000 }),
        target: { kind: "workflow-run", runId: ID },
      })).kind,
      "acquired",
    );
    // alice's renewal to a shorter TTL kept her later expiry, which the
    // record still covers
    assertEquals(recordedTtl(ttls, 4)?.ttlMs, 50_000);
    fence = 5;
    ttls.put = () => Promise.reject(new Error("control plane unreachable"));
    assertEquals(
      (await subject.acquire({
        ...request("user:carol", { ttlMs: 5_000 }),
        target: { kind: "model", modelType: "aws/ec2", modelId: RUN },
      })).kind,
      "not-leading",
    );
  } finally {
    await subject.dispose();
  }
});

Deno.test("takeover grace: a node leading again records its live leases before it removes the records of earlier fences", async () => {
  const shared = memoryControlPlane();
  const ttls = memoryControlPlane();
  const clock = { now: 1_000_000 };
  let fence = 1;
  const locks = fakeLocks();
  const subject = leases(locks, {
    now: () => clock.now,
    persistence: {
      store: new ControlPlaneLeaseStore(shared),
      leaderFence: () => fence,
    },
    takeoverGrace: {
      store: new ControlPlaneCommandLeaseTtlStore(ttls),
      leads: () => true,
      address: "https://serve-a:9090",
    },
  });
  try {
    await subject.adopt();
    assertEquals(
      (await subject.acquire(request("user:alice", { ttlMs: 45_000 }))).kind,
      "acquired",
    );
    fence = 3;
    await subject.adopt({ takeover: true });
    assertEquals(recordedTtl(ttls, 1), undefined);
    assertEquals(recordedTtl(ttls, 3)?.ttlMs, 45_000);
  } finally {
    await subject.dispose();
  }
});

function retakableNode(fence: { value: number }, clock: { now: number }) {
  const shared = memoryControlPlane();
  const ttls = memoryControlPlane();
  const locks = fakeLocks();
  const subject = leases(locks, {
    now: () => clock.now,
    persistence: {
      store: new ControlPlaneLeaseStore(shared),
      leaderFence: () => fence.value,
    },
    takeoverGrace: {
      store: new ControlPlaneCommandLeaseTtlStore(ttls),
      leads: () => true,
      address: "https://serve-a:9090",
    },
  });
  return { ttls, locks, subject };
}

Deno.test("takeover grace: a renewal whose record lands under a fence that has since moved is refused and not extended", async () => {
  const clock = { now: 1_000_000 };
  const fence = { value: 1 };
  const { ttls, subject } = retakableNode(fence, clock);
  try {
    await subject.adopt();
    const taken = await subject.acquire(
      request("user:alice", { ttlMs: 10_000 }),
    );
    assert(taken.kind === "acquired");
    const leaseId = taken.lease.leaseId;
    const before = subject.lease("user:alice", leaseId)?.view.expiresAt;
    const put = ttls.put;
    ttls.put = async (key, data) => {
      await put(key, data);
      // retaken in place while the write was in flight
      fence.value = 2;
    };
    clock.now += 1_000;
    assertEquals(
      await subject.renew("user:alice", leaseId, 40_000),
      "not-leading",
    );
    assertEquals(subject.lease("user:alice", leaseId)?.view.expiresAt, before);
  } finally {
    await subject.dispose();
  }
});

Deno.test("takeover grace: a request already waiting is not granted while a new lead still reads the grace", async () => {
  const clock = { now: 1_000_000 };
  const fence = { value: 1 };
  const { ttls, locks, subject } = retakableNode(fence, clock);
  try {
    await subject.adopt();
    const holder = await subject.acquire(
      request("user:alice", { ttlMs: 10_000 }),
    );
    assert(holder.kind === "acquired");
    const waiting = subject.acquire({
      ...request("user:bob", { ttlMs: 10_000 }),
      waitMs: 5_000,
    });
    // another node's term, read slowly by the new lead
    ttls.records.set(
      commandLeaseTtlKeyOf(2),
      serializeCommandLeaseTtl({
        leaderFence: 2,
        ttlMs: 30_000,
        address: "https://serve-b:9090",
      }),
    );
    const list = ttls.list;
    let release = () => {};
    const held = new Promise<void>((resolve) => release = resolve);
    ttls.list = async (prefix) => {
      await held;
      return await list(prefix);
    };
    fence.value = 3;
    const lead = subject.adopt({ takeover: true });
    await subject.release("user:alice", holder.lease.leaseId);
    assertEquals((await waiting).kind, "not-leading");
    release();
    await lead;
    assert(subject.takeoverGraceRemainingMs() > 0);
    assertEquals(locks.held.size, 0);
  } finally {
    await subject.dispose();
  }
});

Deno.test("takeover grace: a renewal recorded while a new lead reads the grace never stands in for the lead's own record", async () => {
  const clock = { now: 1_000_000 };
  const fence = { value: 1 };
  const { ttls, subject } = retakableNode(fence, clock);
  try {
    await subject.adopt();
    const taken = await subject.acquire(
      request("user:alice", { ttlMs: 30_000 }),
    );
    assert(taken.kind === "acquired");
    ttls.records.set(
      commandLeaseTtlKeyOf(2),
      serializeCommandLeaseTtl({
        leaderFence: 2,
        ttlMs: 30_000,
        address: "https://serve-b:9090",
      }),
    );
    const list = ttls.list;
    let release = () => {};
    const held = new Promise<void>((resolve) => release = resolve);
    ttls.list = async (prefix) => {
      await held;
      return await list(prefix);
    };
    fence.value = 3;
    const lead = subject.adopt({ takeover: true });
    const renewed = await subject.renew(
      "user:alice",
      taken.lease.leaseId,
      30_000,
    );
    assert(typeof renewed === "object");
    assertEquals(recordedTtl(ttls, 3)?.graceUntil, undefined);
    release();
    await lead;
    const record = recordedTtl(ttls, 3);
    assertEquals(record?.ttlMs, 30_000);
    assertEquals(
      record?.graceUntil,
      new Date(clock.now + 30_000).toISOString(),
    );
    assertEquals(recordedTtl(ttls, 2), undefined);
  } finally {
    await subject.dispose();
  }
});

const otherModel: LockTarget = {
  kind: "model",
  modelType: "aws/ec2",
  modelId: "0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a09",
};

function ttlWrites(ttls: ReturnType<typeof memoryControlPlane>) {
  const written: number[] = [];
  const put = ttls.put;
  ttls.put = (key: string, data: Uint8Array) => {
    if (key.startsWith(COMMAND_LEASE_TTLS_PREFIX)) {
      const record = parseCommandLeaseTtl(data);
      if (record !== undefined) written.push(record.ttlMs);
    }
    return put(key, data);
  };
  return written;
}

Deno.test("takeover grace: once a longer command lease ends the record drops back to swamp's own TTL, so a successor waits only that", async () => {
  const shared = memoryControlPlane();
  const clock = { now: 1_000_000 };
  const first = graceNode(shared, 1, clock);
  const second = graceNode(shared, 2, clock);
  try {
    await first.subject.adopt();
    const alice = await first.subject.acquire(
      request("user:alice", { ttlMs: 30_000 }),
    );
    assert(alice.kind === "acquired");
    assertEquals(recordedTtl(shared, 1)?.ttlMs, 30_000);
    await first.subject.release("user:alice", alice.lease.leaseId);
    await waitFor(
      () => recordedTtl(shared, 1)?.ttlMs === SWAMP_COMMAND_LEASE_TTL_MS,
      "the record lowered",
    );

    clock.now += 1_000;
    await second.subject.adopt({ takeover: true });
    assertEquals(
      second.subject.takeoverGraceRemainingMs(),
      SWAMP_COMMAND_LEASE_TTL_MS,
    );
  } finally {
    await first.subject.dispose();
    await second.subject.dispose();
  }
});

Deno.test("takeover grace: the record stays at the longest TTL a live command lease has", async () => {
  const shared = memoryControlPlane();
  const clock = { now: 1_000_000 };
  const first = graceNode(shared, 1, clock);
  try {
    await first.subject.adopt();
    const alice = await first.subject.acquire(
      request("user:alice", { ttlMs: 30_000 }),
    );
    assert(alice.kind === "acquired");
    const bob = await first.subject.acquire({
      ...request("user:bob", { ttlMs: 60_000 }),
      target: otherModel,
    });
    assert(bob.kind === "acquired");
    assertEquals(recordedTtl(shared, 1)?.ttlMs, 60_000);
    await first.subject.release("user:alice", alice.lease.leaseId);
    await first.subject.dispose();
    assertEquals(recordedTtl(shared, 1)?.ttlMs, 60_000);
  } finally {
    await first.subject.dispose();
  }
});

Deno.test("takeover grace: a command lease that expires unrenewed lowers the record as a release does", async () => {
  const shared = memoryControlPlane();
  const clock = { now: 1_000_000 };
  const first = graceNode(shared, 1, clock);
  try {
    await first.subject.adopt();
    const alice = await first.subject.acquire(
      request("user:alice", { ttlMs: 30_000 }),
    );
    assert(alice.kind === "acquired");
    assertEquals(recordedTtl(shared, 1)?.ttlMs, 30_000);
    clock.now += 29_999;
    await first.subject.expireDueForTesting();
    assertEquals(first.subject.size, 1);
    clock.now += 1;
    await first.subject.expireDueForTesting();
    assertEquals(first.subject.size, 0);
    await waitFor(
      () => recordedTtl(shared, 1)?.ttlMs === SWAMP_COMMAND_LEASE_TTL_MS,
      "the record lowered",
    );
  } finally {
    await first.subject.dispose();
  }
});

Deno.test("takeover grace: a command lease renewed to a shorter TTL keeps its later expiry, and the record covers the time it has left", async () => {
  const shared = memoryControlPlane();
  const clock = { now: 1_000_000 };
  const first = graceNode(shared, 1, clock);
  try {
    await first.subject.adopt();
    const alice = await first.subject.acquire(
      request("user:alice", { ttlMs: 60_000 }),
    );
    assert(alice.kind === "acquired");
    const bob = await first.subject.acquire({
      ...request("user:bob", { ttlMs: 30_000 }),
      target: otherModel,
    });
    assert(bob.kind === "acquired");
    // alice renews to a shorter TTL, a reply she may never see: her lease
    // still runs its 60 s
    const renewed = await first.subject.renew(
      "user:alice",
      alice.lease.leaseId,
      10_000,
    );
    assert(typeof renewed === "object");
    assertEquals(renewed.expiresAt, alice.lease.expiresAt);
    await first.subject.release("user:bob", bob.lease.leaseId);
    await first.subject.dispose();
    assertEquals(recordedTtl(shared, 1)?.ttlMs, 60_000);
  } finally {
    await first.subject.dispose();
  }
});

Deno.test("takeover grace: swamp's own command leases write the record once, however many come and go", async () => {
  const shared = memoryControlPlane();
  const written = ttlWrites(shared);
  const clock = { now: 1_000_000 };
  const first = graceNode(shared, 1, clock);
  try {
    await first.subject.adopt();
    assertEquals(written, [0]);
    for (let i = 0; i < 5; i++) {
      const lease = await first.subject.acquire(
        request("user:alice", { ttlMs: SWAMP_COMMAND_LEASE_TTL_MS }),
      );
      assert(lease.kind === "acquired");
      await first.subject.release("user:alice", lease.lease.leaseId);
    }
    assertEquals(written, [0, SWAMP_COMMAND_LEASE_TTL_MS]);
  } finally {
    await first.subject.dispose();
  }
});

Deno.test("takeover grace: a longer lease asked while the record is being lowered is granted only after a raise lands behind the lowering", async () => {
  const shared = memoryControlPlane();
  const written = ttlWrites(shared);
  const put = shared.put;
  let hold: Promise<void> | undefined;
  let open!: () => void;
  shared.put = async (key: string, data: Uint8Array) => {
    if (hold !== undefined && key.startsWith(COMMAND_LEASE_TTLS_PREFIX)) {
      await hold;
    }
    return await put(key, data);
  };
  const clock = { now: 1_000_000 };
  const first = graceNode(shared, 1, clock);
  try {
    await first.subject.adopt();
    const alice = await first.subject.acquire(
      request("user:alice", { ttlMs: 30_000 }),
    );
    assert(alice.kind === "acquired");
    hold = new Promise<void>((resolve) => open = resolve);
    const released = first.subject.release("user:alice", alice.lease.leaseId);
    let granted = false;
    const bob = first.subject.acquire({
      ...request("user:bob", { ttlMs: 30_000 }),
      target: otherModel,
    }).then((outcome) => {
      granted = true;
      return outcome;
    });
    for (let turn = 0; turn < 50; turn++) await Promise.resolve();
    assertEquals(granted, false, "granted before the record covered it");
    assertEquals(recordedTtl(shared, 1)?.ttlMs, 30_000);
    hold = undefined;
    open();
    await released;
    const outcome = await bob;
    assert(outcome.kind === "acquired");
    assertEquals(written.slice(-2), [SWAMP_COMMAND_LEASE_TTL_MS, 30_000]);
    assertEquals(recordedTtl(shared, 1)?.ttlMs, 30_000);
  } finally {
    await first.subject.dispose();
  }
});

Deno.test("takeover grace: a lowering that cannot be written leaves the record higher, which a successor waits out", async () => {
  const shared = memoryControlPlane();
  const put = shared.put;
  let failing = false;
  let failedWrites = 0;
  shared.put = (key: string, data: Uint8Array) => {
    if (failing && key.startsWith(COMMAND_LEASE_TTLS_PREFIX)) {
      failedWrites++;
      return Promise.reject(new Error("bucket unreachable"));
    }
    return put(key, data);
  };
  const clock = { now: 1_000_000 };
  const first = graceNode(shared, 1, clock);
  const second = graceNode(shared, 2, clock);
  try {
    await first.subject.adopt();
    const alice = await first.subject.acquire(
      request("user:alice", { ttlMs: 30_000 }),
    );
    assert(alice.kind === "acquired");
    failing = true;
    await first.subject.release("user:alice", alice.lease.leaseId);
    await waitFor(() => failedWrites > 0, "the lowering tried");
    failing = false;
    assertEquals(recordedTtl(shared, 1)?.ttlMs, 30_000);
    // a lease of swamp's own TTL is covered without a write
    const bob = await first.subject.acquire(
      request("user:bob", { ttlMs: SWAMP_COMMAND_LEASE_TTL_MS }),
    );
    assert(bob.kind === "acquired");
    assertEquals(recordedTtl(shared, 1)?.ttlMs, 30_000);

    await second.subject.adopt({ takeover: true });
    assertEquals(second.subject.takeoverGraceRemainingMs(), 30_000);
  } finally {
    await first.subject.dispose();
    await second.subject.dispose();
  }
});

Deno.test("DatastoreLockLeases.acquire: a grant names how long its request was held, measured before the lease's TTL started; one with no arrival time names none", async () => {
  const subject = leases(fakeLocks());
  try {
    const before = performance.now();
    const held = await subject.acquire({
      ...request("user:alice", { ttlMs: 10_000 }),
      receivedAt: before - 5_000,
    });
    assert(held.kind === "acquired");
    const waited = held.lease.waitedMs;
    assert(waited !== undefined && waited >= 5_000, `waited ${waited}`);
    assert(waited <= performance.now() - before + 5_000, `waited ${waited}`);
    await subject.release("user:alice", held.lease.leaseId);
    const plain = await subject.acquire(request("user:alice"));
    assert(plain.kind === "acquired");
    assertEquals(plain.lease.waitedMs, undefined);
  } finally {
    await subject.dispose();
  }
});

const OTHER: LockTarget = {
  kind: "model",
  modelType: "aws/ec2",
  modelId: RUN,
};

/** a run's own lease, as swamp takes it */
function command(principal: string, target = model, requestId?: string) {
  return {
    ...request(principal, { ttlMs: SWAMP_COMMAND_LEASE_TTL_MS }),
    target,
    fenced: () => Promise.resolve({ leaseFence: undefined, names: [] }),
    ...(requestId === undefined ? {} : { requestId }),
  };
}

function teamNode(
  shared: ReturnType<typeof memoryControlPlane>,
  leaderFence: number | (() => number),
  clock: { now: number },
  options: Partial<DatastoreLockLeasesOptions> & { leads?: () => boolean } = {},
) {
  const { leads = () => true, ...rest } = options;
  const store = new ControlPlaneLeaseStore(shared);
  const fence = typeof leaderFence === "number"
    ? () => leaderFence
    : leaderFence;
  return node(shared, fence, {
    now: () => clock.now,
    adoptRetryMs: 5,
    persistence: {
      store,
      leaderFence: fence,
      handover: { store, leads },
    },
    takeoverGrace: {
      store: new ControlPlaneCommandLeaseTtlStore(shared),
      leads: () => true,
      address: `https://serve-${fence()}:9090`,
    },
    ...rest,
  });
}

const handoverKeys = (shared: ReturnType<typeof memoryControlPlane>) =>
  [...shared.records.keys()].filter((key) => key.endsWith("/handover"));

Deno.test("command lease handover: a run's lease is renewed and released at the next leader under its own id and fence, and its record goes once adopted", async () => {
  const shared = memoryControlPlane();
  const clock = { now: 1_000_000 };
  const first = teamNode(shared, 1, clock);
  const second = teamNode(shared, 2, clock);
  try {
    await first.subject.adopt();
    const taken = await first.subject.acquire(command("user:alice"));
    assert(taken.kind === "acquired");
    clock.now += 3_000;
    await first.subject.dispose();
    assertEquals(first.subject.size, 0);
    assertEquals(handoverKeys(shared), ["leases/1/handover"]);

    clock.now += 2_000;
    await second.subject.adopt({ takeover: true });
    assertEquals(second.subject.adopting, false);
    assertEquals(second.subject.fencedLeaseOn(model), {
      leaseId: taken.lease.leaseId,
      principal: "user:alice",
      fence: taken.lease.fence,
    });
    assertEquals(handoverKeys(shared), []);
    assertEquals(recordedTtl(shared, 2)?.ttlMs, 5_000 + 10_000);
    const renewed = await second.subject.renew(
      "user:alice",
      taken.lease.leaseId,
      SWAMP_COMMAND_LEASE_TTL_MS,
    );
    assert(typeof renewed === "object");
    assertEquals(renewed.holdMs, undefined);
    assertEquals(
      await second.subject.release("user:alice", taken.lease.leaseId),
      true,
    );
    assertEquals(second.locks.held.size, 0);
  } finally {
    await first.subject.dispose();
    await second.subject.dispose();
  }
});

Deno.test("command lease handover: between stop and dispose a lease is still renewed and released, and none is granted", async () => {
  const shared = memoryControlPlane();
  const clock = { now: 1_000_000 };
  const leader = teamNode(shared, 1, clock);
  await leader.subject.adopt();
  const kept = await leader.subject.acquire(command("user:alice"));
  const ended = await leader.subject.acquire(command("user:bob", OTHER));
  assert(kept.kind === "acquired" && ended.kind === "acquired");
  leader.subject.stop();
  assert(
    typeof await leader.subject.renew(
      "user:alice",
      kept.lease.leaseId,
      SWAMP_COMMAND_LEASE_TTL_MS,
    ) === "object",
  );
  assertEquals(
    await leader.subject.release("user:bob", ended.lease.leaseId),
    true,
  );
  const late = await leader.subject.acquire(command("user:carol", OTHER));
  assert(late.kind !== "acquired", late.kind);
  await leader.subject.dispose();
  const left = await new ControlPlaneLeaseStore(shared).readHandover(1);
  assertEquals(left?.leases.map((lease) => lease.leaseId), [
    kept.lease.leaseId,
  ]);
});

Deno.test("command lease handover: a leader that lost its lead hands nothing over", async () => {
  const shared = memoryControlPlane();
  const clock = { now: 1_000_000 };
  const deposed = teamNode(shared, 1, clock, { leads: () => false });
  await deposed.subject.adopt();
  const taken = await deposed.subject.acquire(command("user:alice"));
  assert(taken.kind === "acquired");
  await deposed.subject.dispose();
  assertEquals(handoverKeys(shared), []);
});

Deno.test("command lease handover: a fence moved in place mid-term still hands over where the next leader reads", async () => {
  const shared = memoryControlPlane();
  const clock = { now: 1_000_000 };
  let fence = 1;
  const first = teamNode(shared, () => fence, clock);
  const next = teamNode(shared, 3, clock);
  try {
    await first.subject.adopt();
    const taken = await first.subject.acquire(command("user:alice"));
    assert(taken.kind === "acquired");
    fence = 2;
    await first.subject.dispose();
    await next.subject.adopt({ takeover: true });
    assertEquals(
      next.subject.fencedLeaseOn(model)?.leaseId,
      taken.lease.leaseId,
    );
  } finally {
    await next.subject.dispose();
  }
});

Deno.test("command lease handover: a lease past its end and the clock skew is not adopted, one within the skew is", async () => {
  for (const [waited, adopted] of [[19_999, true], [20_000, false]] as const) {
    const shared = memoryControlPlane();
    const clock = { now: 1_000_000 };
    const first = teamNode(shared, 1, clock);
    const second = teamNode(shared, 2, clock);
    try {
      await first.subject.adopt();
      await first.subject.acquire(command("user:alice"));
      await first.subject.dispose();
      clock.now += waited;
      await second.subject.adopt({ takeover: true });
      assertEquals(second.subject.size, adopted ? 1 : 0, `${waited}`);
      assertEquals(second.subject.adopting, false);
      assertEquals(handoverKeys(shared), []);
    } finally {
      await second.subject.dispose();
    }
  }
});

Deno.test("command lease handover: a forged TTL or time left holds a key no longer than the longest TTL allows", async () => {
  const shared = memoryControlPlane();
  const clock = { now: 1_000_000 };
  const store = new ControlPlaneLeaseStore(shared);
  await store.adopt(1);
  await store.saveHandover(1, {
    recordedAt: new Date(clock.now + 86_400_000).toISOString(),
    leases: [{
      leaseId: crypto.randomUUID(),
      lockKey: lockKeyOf(model),
      principal: "user:mallory",
      fence: 1,
      ttlMs: 86_400_000,
      remainingMs: 86_400_000,
    }],
  });
  const next = teamNode(shared, 2, clock, { maxTtlMs: 120_000 });
  try {
    await next.subject.adopt({ takeover: true });
    assertEquals(next.subject.size, 1);
    clock.now += 120_000 + 10_000;
    await next.subject.expireDueForTesting();
    assertEquals(next.subject.size, 0);
  } finally {
    await next.subject.dispose();
  }
});

Deno.test("command lease handover: one busy lock holds back no other lease, its cancel waits, and a leader stopping meanwhile hands it on", async () => {
  const shared = memoryControlPlane();
  const clock = { now: 1_000_000 };
  const requestId = crypto.randomUUID();
  const first = teamNode(shared, 1, clock);
  // a wait on the busy lock would never end, as this clock stands still
  const second = teamNode(shared, 2, clock);
  const third = teamNode(shared, 3, clock);
  try {
    await first.subject.adopt();
    const busy = await first.subject.acquire(
      command("user:alice", model, requestId),
    );
    const free = await first.subject.acquire(command("user:bob", OTHER));
    assert(busy.kind === "acquired" && free.kind === "acquired");
    await first.subject.dispose();

    second.locks.serveTakes(lockKeyOf(model));
    await second.subject.adopt({ takeover: true });
    assertEquals(
      second.subject.fencedLeaseOn(OTHER)?.leaseId,
      free.lease.leaseId,
    );
    assertEquals(second.subject.adoptionPendingFor(model), true);
    assertEquals(second.subject.adoptionPendingFor(OTHER), false);
    assertEquals(second.subject.handoverPending, true);
    assertEquals(handoverKeys(shared), ["leases/2/handover"]);
    await second.subject.dispose();

    await third.subject.adopt({ takeover: true });
    assertEquals(third.subject.size, 2);
    assertEquals(third.subject.handoverPending, false);
    assertEquals(
      third.subject.fencedLeaseOn(model)?.leaseId,
      busy.lease.leaseId,
    );
    await third.subject.cancelRequest("user:alice", requestId);
    assertEquals(third.subject.fencedLeaseOn(model), undefined);
  } finally {
    await second.subject.dispose();
    await third.subject.dispose();
  }
});

Deno.test("command lease handover: a lease ended while another is still unsettled is not brought back by the retry", async () => {
  const shared = memoryControlPlane();
  const clock = { now: 1_000_000 };
  const first = teamNode(shared, 1, clock);
  const second = teamNode(shared, 2, clock);
  try {
    await first.subject.adopt();
    await first.subject.acquire(command("user:alice"));
    const ended = await first.subject.acquire(command("user:bob", OTHER));
    assert(ended.kind === "acquired");
    await first.subject.dispose();
    second.locks.serveTakes(lockKeyOf(model));
    await second.subject.adopt({ takeover: true });
    assertEquals(
      await second.subject.release("user:bob", ended.lease.leaseId),
      true,
    );
    second.locks.held.delete(lockKeyOf(model));
    await waitFor(() => !second.subject.adopting, "the busy lease adopted");
    assertEquals(second.subject.size, 1);
    assertEquals(second.subject.fencedLeaseOn(OTHER), undefined);
    assertEquals(handoverKeys(shared), []);
  } finally {
    await second.subject.dispose();
  }
});

Deno.test("command lease handover: its record stays until a TTL record covers the adopted leases", async () => {
  const shared = memoryControlPlane();
  const ttls = memoryControlPlane();
  const clock = { now: 1_000_000 };
  const grace = {
    store: new ControlPlaneCommandLeaseTtlStore(ttls),
    leads: () => true,
    address: "https://serve-2:9090",
  };
  const first = teamNode(shared, 1, clock);
  const second = teamNode(shared, 2, clock, { takeoverGrace: grace });
  try {
    await first.subject.adopt();
    await first.subject.acquire(command("user:alice"));
    await first.subject.dispose();
    const put = ttls.put;
    ttls.put = () => Promise.reject(new Error("control plane unreachable"));
    await second.subject.adopt({ takeover: true });
    assertEquals(second.subject.size, 1);
    assertEquals(second.subject.adopting, true);
    assertEquals(handoverKeys(shared), ["leases/2/handover"]);
    ttls.put = put;
    await waitFor(() => !second.subject.adopting, "the TTL recorded");
    assertEquals(recordedTtl(ttls, 2)?.ttlMs, 10_000 + 10_000);
    assertEquals(handoverKeys(shared), []);
  } finally {
    await second.subject.dispose();
  }
});

Deno.test("command lease handover: an explicit lease on the key wins over a handed-over one", async () => {
  const shared = memoryControlPlane();
  const clock = { now: Date.now() };
  const first = teamNode(shared, 1, clock);
  const second = teamNode(shared, 2, clock);
  try {
    await first.subject.adopt();
    const taken = await first.subject.acquire(explicit("user:alice"));
    assert(taken.kind === "acquired");
    await first.subject.dispose();
    await new ControlPlaneLeaseStore(shared).saveHandover(1, {
      recordedAt: new Date(clock.now).toISOString(),
      leases: [{
        leaseId: crypto.randomUUID(),
        lockKey: lockKeyOf(model),
        principal: "user:bob",
        fence: 1,
        ttlMs: 10_000,
        remainingMs: 10_000,
      }],
    });
    await second.subject.adopt({ takeover: true });
    assertEquals(
      second.subject.fencedLeaseOn(model)?.leaseId,
      taken.lease.leaseId,
    );
    assertEquals(second.subject.size, 1);
    assertEquals(second.subject.adopting, false);
  } finally {
    await second.subject.dispose();
  }
});

Deno.test("command lease handover: a handover that cannot be written ends the leases with their leader, and the stop still completes", async () => {
  const shared = memoryControlPlane();
  const clock = { now: 1_000_000 };
  const leader = teamNode(shared, 1, clock);
  await leader.subject.adopt();
  await leader.subject.acquire(command("user:alice"));
  shared.put = () => Promise.reject(new Error("control plane unreachable"));
  await leader.subject.dispose();
  assertEquals(leader.subject.size, 0);
  assertEquals(leader.locks.held.size, 0);
  assertEquals(handoverKeys(shared), []);
});

Deno.test("command lease handover: restarted again and again unrenewed, a lease gets the clock skew once, not once per restart", async () => {
  const shared = memoryControlPlane();
  const clock = { now: 1_000_000 };
  const first = teamNode(shared, 1, clock);
  await first.subject.adopt();
  await first.subject.acquire(command("user:alice"));
  await first.subject.dispose();
  const sizes: number[] = [];
  for (const fence of [2, 3, 4, 5]) {
    clock.now += 6_000;
    const next = teamNode(shared, fence, clock);
    await next.subject.adopt({ takeover: true });
    sizes.push(next.subject.size);
    await next.subject.dispose();
  }
  // a 10 s lease and 10 s of skew: gone at 24 s
  assertEquals(sizes, [1, 1, 1, 0]);
});
