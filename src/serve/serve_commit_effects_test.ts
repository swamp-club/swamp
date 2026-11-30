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
import { waitFor } from "@swamp-club/swamp-testing";
import { ModelType } from "../domain/models/model_type.ts";
import { partitionOf } from "../domain/datastore_v3/partition_key.ts";
import type { PartitionKey } from "../domain/datastore_v3/partition_key.ts";
import { CommitsCompactedError } from "../domain/datastore_v3/commit_store.ts";
import type { Commit } from "../domain/datastore_v3/commit.ts";
import { initializeLogging } from "../infrastructure/logging/logger.ts";
import {
  ServeCommitEffects,
  type ServeCommitEffectsDeps,
} from "./serve_commit_effects.ts";

await initializeLogging({});

const ID = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const GRANT = partitionOf({
  kind: "model",
  type: ModelType.create("swamp/grant"),
  id: ID,
});

function fakeSource() {
  const rows: {
    cursor: number;
    partition: PartitionKey;
    principal?: string;
    fence?: number;
  }[] = [];
  let compactedTo = 0;
  let unappliedFrom: number | undefined;
  const listeners = new Set<(replaced: boolean) => void>();
  const source = {
    datastore: {
      readModel: {
        cursor: () => unappliedFrom ?? rows.at(-1)?.cursor ?? compactedTo,
      },
      commitStore: {
        highWaterMark: () => ({ cursor: rows.at(-1)?.cursor ?? compactedTo }),
        changesSince: (cursor: number, limit: number) => {
          if (cursor < compactedTo) {
            return Promise.reject(new CommitsCompactedError(compactedTo, "x"));
          }
          return Promise.resolve(
            rows.filter((row) => row.cursor > cursor).slice(0, limit).map((
              row,
            ) => ({
              cursor: row.cursor,
              commit: {
                partition: row.partition,
                principal: row.principal,
                fence: row.fence,
              },
            })),
          );
        },
      },
    },
    onMoved: (listener: (replaced: boolean) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as ServeCommitEffectsDeps["source"];
  return {
    source,
    land(partition: PartitionKey) {
      this.landQuietly(partition);
      for (const listener of listeners) listener(false);
    },
    landUnapplied(partition: PartitionKey) {
      unappliedFrom ??= rows.at(-1)?.cursor ?? compactedTo;
      this.land(partition);
    },
    applied() {
      unappliedFrom = undefined;
    },
    restored() {
      for (const listener of listeners) listener(true);
    },
    landQuietly(
      partition: PartitionKey,
      stamp: { principal?: string; fence?: number } = {},
    ) {
      rows.push({
        cursor: (rows.at(-1)?.cursor ?? compactedTo) + 1,
        partition,
        ...stamp,
      });
    },
    landStamped(
      partition: PartitionKey,
      stamp: { principal?: string; fence?: number },
    ) {
      this.landQuietly(partition, stamp);
      for (const listener of listeners) listener(false);
    },
    replace(cursor: number) {
      rows.length = 0;
      compactedTo = cursor;
      for (const listener of listeners) listener(true);
    },
  };
}

function setup(follower = true, slowPolicy = false) {
  const store = fakeSource();
  const calls = { policy: 0, config: 0 };
  const gate = Promise.withResolvers<void>();
  const effects = new ServeCommitEffects({
    source: store.source,
    reloadPolicy: () => {
      calls.policy++;
      return slowPolicy ? gate.promise : Promise.resolve();
    },
    checkConfig: () => calls.config++,
    isFollower: () => follower,
  });
  const passes = { applied: 0 };
  effects.onApplied(() => passes.applied++);
  effects.start();
  return { store, calls, passes, effects, release: () => gate.resolve() };
}

Deno.test("ServeCommitEffects: a grant commit reloads the policy", async () => {
  const { store, calls, effects } = setup();
  try {
    store.land(
      partitionOf({
        kind: "model",
        type: ModelType.create("swamp/grant"),
        id: ID,
      }),
    );
    effects.poke();
    await waitFor(() => calls.policy === 1, "calls.policy === 1");
    await effects.settled();
    assertEquals(calls, { policy: 1, config: 0 });
  } finally {
    await effects.stop();
  }
});

Deno.test("ServeCommitEffects: a lockfile or definition commit runs the config check; runtime data leaves the catalog to the read model", async () => {
  const { store, calls, passes, effects } = setup();
  try {
    store.land(partitionOf({ kind: "run", workflowId: ID, runId: ID }));
    effects.poke();
    await waitFor(() => passes.applied === 1, "the pass applied");
    await effects.settled();
    assertEquals(calls, { policy: 0, config: 0 });
    store.land(partitionOf({ kind: "lockfile" }));
    effects.poke();
    await waitFor(() => calls.config === 1, "calls.config === 1");
    store.land(
      partitionOf({ kind: "config", definitionKind: "model", name: "web" }),
    );
    effects.poke();
    await waitFor(() => calls.config === 2, "calls.config === 2");
  } finally {
    await effects.stop();
  }
});

Deno.test("ServeCommitEffects: a copy replaced behind what was read reloads the policy and runs the config check", async () => {
  const { store, calls, passes, effects } = setup();
  try {
    store.land(partitionOf({ kind: "run", workflowId: ID, runId: ID }));
    store.land(partitionOf({ kind: "run", workflowId: ID, runId: ID }));
    effects.poke();
    await waitFor(() => passes.applied >= 1, "the pass applied");
    await effects.settled();
    store.replace(0);
    effects.poke();
    await waitFor(
      () => calls.policy === 1 && calls.config === 1,
      "calls.policy === 1 && calls.config === 1",
    );
  } finally {
    await effects.stop();
  }
});

Deno.test("ServeCommitEffects: stops watching once stopped", async () => {
  const { store, calls, effects } = setup();
  await effects.stop();
  store.land(partitionOf({ kind: "lockfile" }));
  await effects.settled();
  assertEquals(calls, { policy: 0, config: 0 });
});

Deno.test("ServeCommitEffects: on the leader only the config check runs; its own writes keep its catalog and policy current", async () => {
  const { store, calls, effects } = setup(false);
  try {
    store.land(
      partitionOf({
        kind: "model",
        type: ModelType.create("swamp/grant"),
        id: ID,
      }),
    );
    store.land(partitionOf({ kind: "lockfile" }));
    await waitFor(() => calls.config === 1, "the config check");
    await effects.settled();
    assertEquals(calls, { policy: 0, config: 1 });
  } finally {
    await effects.stop();
  }
});

Deno.test("ServeCommitEffects.poke: finds commits another process landed in a shared copy", async () => {
  const { store, calls, effects } = setup();
  try {
    store.landQuietly(partitionOf({ kind: "lockfile" }));
    await effects.settled();
    assertEquals(calls.config, 0);
    effects.poke();
    await waitFor(() => calls.config === 1, "the config check");
  } finally {
    await effects.stop();
  }
});

Deno.test("ServeCommitEffects: a replaced copy refreshes everything, even with its head at or past what was read", async () => {
  const { store, calls, passes, effects } = setup();
  try {
    store.land(partitionOf({ kind: "run", workflowId: ID, runId: ID }));
    effects.poke();
    await waitFor(() => passes.applied === 1, "the first pass");
    await effects.settled();
    store.restored();
    effects.poke();
    await waitFor(
      () => calls.policy === 1 && calls.config === 1,
      "a full refresh",
    );
  } finally {
    await effects.stop();
  }
});

Deno.test("ServeCommitEffects: a follower reloads only once its copy is caught up, so a restore reads the restored grants", async () => {
  const { store, calls, effects } = setup();
  try {
    store.restored();
    store.landUnapplied(GRANT);
    await effects.settled();
    assertEquals(calls, { policy: 0, config: 0 });
    store.applied();
    effects.poke();
    await waitFor(() => calls.policy === 1, "the policy reloaded");
  } finally {
    await effects.stop();
  }
});

Deno.test("ServeCommitEffects: a poke leaves a commit its read model has not applied for the poke after it", async () => {
  const { store, calls, passes, effects } = setup();
  try {
    store.land(partitionOf({ kind: "run", workflowId: ID, runId: ID }));
    store.landUnapplied(GRANT);
    effects.poke();
    await waitFor(() => passes.applied === 1, "the first pass");
    await effects.settled();
    assertEquals(calls.policy, 0);
    store.applied();
    effects.poke();
    await waitFor(() => calls.policy === 1, "the policy reloaded");
  } finally {
    await effects.stop();
  }
});

Deno.test("ServeCommitEffects: a pass queued before a restore does not spend the restore's refresh", async () => {
  const { store, calls, effects, release } = setup(true, true);
  try {
    store.land(GRANT);
    effects.poke();
    await waitFor(() => calls.policy === 1, "the first reload started");
    effects.poke();
    store.restored();
    release();
    await effects.settled();
    assertEquals(calls.policy, 1);
    effects.poke();
    await waitFor(() => calls.policy === 2, "the restore's refresh");
  } finally {
    release();
    await effects.stop();
  }
});

Deno.test("ServeCommitEffects: a follower taking the lead applies what its takeover restored before it leads", async () => {
  let follower = true;
  const store = fakeSource();
  const calls = { policy: 0, config: 0 };
  const effects = new ServeCommitEffects({
    source: store.source,
    reloadPolicy: () => {
      calls.policy++;
      return Promise.resolve();
    },
    checkConfig: () => calls.config++,
    isFollower: () => follower,
  });
  effects.start();
  try {
    store.land(GRANT);
    effects.poke();
    await effects.settled();
    assertEquals(calls, { policy: 1, config: 0 });
    follower = false;
    store.land(GRANT);
    await effects.settled();
    assertEquals(calls, { policy: 1, config: 0 });
  } finally {
    await effects.stop();
  }
});

function failingSetup(
  fail: () => boolean,
  follower: () => boolean = () => true,
) {
  const store = fakeSource();
  let reloads = 0;
  const effects = new ServeCommitEffects({
    source: store.source,
    reloadPolicy: () => {
      reloads++;
      return fail()
        ? Promise.reject(new Error("unreadable"))
        : Promise.resolve();
    },
    checkConfig: () => {},
    isFollower: follower,
  });
  effects.start();
  return { store, effects, reloads: () => reloads };
}

Deno.test("ServeCommitEffects: a follower's applied cursor moves only once its read model applied a commit and its effects ran (swamp-club#4207)", async () => {
  const { store, effects } = setup();
  const moves: number[] = [];
  const off = effects.onApplied(() => moves.push(effects.appliedCursor()));
  try {
    store.landUnapplied(GRANT);
    effects.poke();
    await effects.settled();
    assertEquals(effects.appliedCursor(), 0);
    store.applied();
    effects.poke();
    await effects.settled();
    assertEquals(effects.appliedCursor(), 1);
    assertEquals(moves, [1]);
  } finally {
    off();
    await effects.stop();
  }
});

Deno.test("ServeCommitEffects: a reload that fails leaves a follower's policy unknown and its cursor in place, and the next poke retries it (swamp-club#4207)", async () => {
  let fail = true;
  const { store, effects, reloads } = failingSetup(() => fail);
  try {
    store.land(GRANT);
    effects.poke();
    await effects.settled();
    assertEquals(reloads(), 1);
    assertEquals(effects.policyKnown(), false);
    assertEquals(effects.appliedCursor(), 0);
    fail = false;
    effects.poke();
    await effects.settled();
    assertEquals(reloads(), 2);
    assertEquals(effects.policyKnown(), true);
    assertEquals(effects.appliedCursor(), 1);
  } finally {
    await effects.stop();
  }
});

Deno.test("ServeCommitEffects: a node that takes the lead while its policy is unknown reloads it (swamp-club#4207)", async () => {
  let fail = true;
  let follower = true;
  const { store, effects, reloads } = failingSetup(() => fail, () => follower);
  try {
    store.land(GRANT);
    effects.poke();
    await effects.settled();
    assertEquals(effects.policyKnown(), false);
    fail = false;
    follower = false;
    store.land(partitionOf({ kind: "lockfile" }));
    await waitFor(() => effects.policyKnown(), "the policy reloaded");
    assertEquals(reloads(), 2);
  } finally {
    await effects.stop();
  }
});

Deno.test("ServeCommitEffects: a copy replaced below what was applied moves the applied cursor down to its head (swamp-club#4207)", async () => {
  const { store, effects } = setup();
  try {
    store.land(partitionOf({ kind: "run", workflowId: ID, runId: ID }));
    store.land(partitionOf({ kind: "run", workflowId: ID, runId: ID }));
    effects.poke();
    await waitFor(() => effects.appliedCursor() === 2, "applied to 2");
    await effects.settled();
    store.replace(1);
    effects.poke();
    await effects.settled();
    assertEquals(effects.appliedCursor(), 1);
  } finally {
    await effects.stop();
  }
});

Deno.test("ServeCommitEffects.stop: a pass in flight ends without reloading the policy (swamp-club#4327)", async () => {
  const { store, calls, effects } = setup();
  const commitStore = store.source.datastore.commitStore as unknown as {
    changesSince: (cursor: number, limit: number) => Promise<unknown>;
  };
  const read = commitStore.changesSince;
  const reading = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  commitStore.changesSince = async (cursor, limit) => {
    reading.resolve();
    await gate.promise;
    return await read(cursor, limit);
  };
  store.land(GRANT);
  effects.poke();
  await reading.promise;
  const stopping = effects.stop();
  gate.resolve();
  await stopping;
  await effects.settled();
  assertEquals(calls, { policy: 0, config: 0 });
});

Deno.test("ServeCommitEffects: an integration commit reloads the directory on a leader and a follower, never the policy", async () => {
  for (const follower of [true, false]) {
    const store = fakeSource();
    let policy = 0;
    let integrations = 0;
    const effects = new ServeCommitEffects({
      source: store.source,
      reloadPolicy: () => {
        policy++;
        return Promise.resolve();
      },
      reloadIntegrations: () => {
        integrations++;
        return Promise.resolve();
      },
      checkConfig: () => {},
      isFollower: () => follower,
    });
    effects.start();
    try {
      store.land(partitionOf({
        kind: "model",
        type: ModelType.create("swamp/integration"),
        id: ID,
      }));
      effects.poke();
      await waitFor(() => integrations === 1, "the directory reloaded");
      assertEquals(policy, 0);
    } finally {
      await effects.stop();
    }
  }
});

Deno.test("ServeCommitEffects: a delegation commit reloads the delegation directory on a leader and a follower, never the policy", async () => {
  for (const follower of [true, false]) {
    const store = fakeSource();
    let policy = 0;
    let delegations = 0;
    const effects = new ServeCommitEffects({
      source: store.source,
      reloadPolicy: () => {
        policy++;
        return Promise.resolve();
      },
      reloadDelegations: () => {
        delegations++;
        return Promise.resolve();
      },
      checkConfig: () => {},
      isFollower: () => follower,
    });
    effects.start();
    try {
      store.land(partitionOf({
        kind: "model",
        type: ModelType.create("swamp/delegation"),
        id: ID,
      }));
      effects.poke();
      await waitFor(() => delegations === 1, "the directory reloaded");
      assertEquals(policy, 0);
    } finally {
      await effects.stop();
    }
  }
});

const RELEASE = partitionOf({
  kind: "model",
  type: ModelType.create("swamp/policy-release"),
  id: ID,
});

function releaseSetup(
  options: {
    unreadable?: boolean;
    head?: { principal?: string; fence?: number };
  } = {},
) {
  const store = fakeSource();
  const calls = { policy: 0, applied: 0, narrowed: 0 };
  let leaderFence: number | undefined = 7;
  const effects = new ServeCommitEffects({
    source: store.source,
    reloadPolicy: () => {
      calls.policy++;
      return Promise.resolve();
    },
    checkConfig: () => {},
    isFollower: () => true,
    releases: {
      leaderFence: () => leaderFence,
      headReleaseCommit: () =>
        Promise.resolve(
          options.head === undefined ? undefined : {
            partition: RELEASE,
            ...options.head,
          } as unknown as Commit,
        ),
      applyRelease: () => {
        if (options.unreadable) {
          return Promise.reject(new Error("not a policy release"));
        }
        calls.applied++;
        return Promise.resolve();
      },
      narrowRelease: () => {
        calls.narrowed++;
        return Promise.resolve();
      },
    },
  });
  effects.start();
  return {
    store,
    calls,
    effects,
    takeover(fence: number) {
      leaderFence = fence;
    },
  };
}

async function pass(
  store: ReturnType<typeof fakeSource>,
  effects: ServeCommitEffects,
) {
  effects.poke();
  await effects.settled();
  store.applied();
}

const STEP_LEASE = partitionOf({
  kind: "model",
  type: ModelType.create("swamp/step-lease"),
  id: ID,
});

Deno.test("ServeCommitEffects: a follower enforcing the leader's release only narrows for a grant commit the leader may be holding", async () => {
  const { store, calls, effects } = releaseSetup();
  try {
    store.landStamped(RELEASE, { fence: 7 });
    await pass(store, effects);
    // applied, then narrowed against the latest grants
    assertEquals(calls, { policy: 0, applied: 1, narrowed: 1 });
    assertEquals(effects.followsLeaderRelease(), true);
    store.landStamped(GRANT, { fence: 7 });
    await pass(store, effects);
    assertEquals(calls, { policy: 0, applied: 1, narrowed: 2 });
  } finally {
    await effects.stop();
  }
});

Deno.test("ServeCommitEffects: a step lease or worker commit never rebuilds a follower's policy", async () => {
  const { store, calls, effects } = setup();
  try {
    store.land(STEP_LEASE);
    store.land(partitionOf({
      kind: "model",
      type: ModelType.create("swamp/worker"),
      id: ID,
    }));
    await pass(store, effects);
    assertEquals(calls.policy, 0);
  } finally {
    await effects.stop();
  }
});

Deno.test("ServeCommitEffects: until the current leader has released, a follower rebuilds for grant commits so revokes reach it", async () => {
  const { store, calls, effects, takeover } = releaseSetup();
  try {
    store.landStamped(GRANT, { fence: 7 });
    await pass(store, effects);
    assertEquals(calls.policy, 1);
    store.landStamped(RELEASE, { fence: 7 });
    await pass(store, effects);
    assertEquals(effects.followsLeaderRelease(), true);
    takeover(8);
    assertEquals(effects.followsLeaderRelease(), false);
    store.landStamped(GRANT, { fence: 8 });
    await pass(store, effects);
    assertEquals(calls.policy, 2);
  } finally {
    await effects.stop();
  }
});

Deno.test("ServeCommitEffects: a release with a principal, or under another fence, is not enforced", async () => {
  const { store, calls, effects } = releaseSetup();
  try {
    store.landStamped(RELEASE, { fence: 7, principal: "user:mallory" });
    store.landStamped(RELEASE, { fence: 6 });
    await pass(store, effects);
    assertEquals(calls.applied, 0);
    assertEquals(effects.followsLeaderRelease(), false);
  } finally {
    await effects.stop();
  }
});

Deno.test("ServeCommitEffects: a release that cannot be read rebuilds the policy at once instead of refusing reads", async () => {
  const { store, calls, effects } = releaseSetup({ unreadable: true });
  try {
    store.landStamped(RELEASE, { fence: 7 });
    await pass(store, effects);
    assertEquals(calls, { policy: 1, applied: 0, narrowed: 0 });
    assertEquals(effects.policyKnown(), true);
    assertEquals(effects.followsLeaderRelease(), false);
  } finally {
    await effects.stop();
  }
});

Deno.test("ServeCommitEffects.adoptLeaderRelease: a starting follower enforces the head release only when the current leader wrote it", async () => {
  const matching = releaseSetup({ head: { fence: 7 } });
  const stale = releaseSetup({ head: { fence: 5 } });
  try {
    assertEquals(await matching.effects.adoptLeaderRelease(), true);
    assertEquals(matching.calls.applied, 1);
    assertEquals(await stale.effects.adoptLeaderRelease(), false);
    assertEquals(stale.calls.applied, 0);
  } finally {
    await matching.effects.stop();
    await stale.effects.stop();
  }
});

Deno.test("ServeCommitEffects: a release is narrowed as it is applied, and a head that moved meanwhile is checked before it is kept", async () => {
  const store = fakeSource();
  const order: string[] = [];
  const heads = [
    { partition: RELEASE, fence: 7, seq: 1 },
    { partition: RELEASE, fence: 7, seq: 2 },
    { partition: RELEASE, fence: 7, seq: 2 },
  ];
  const effects = new ServeCommitEffects({
    source: store.source,
    reloadPolicy: () => Promise.resolve(),
    checkConfig: () => {},
    isFollower: () => true,
    releases: {
      leaderFence: () => 7,
      headReleaseCommit: () =>
        Promise.resolve(heads.shift() as unknown as Commit),
      applyRelease: () => {
        order.push("apply");
        return Promise.resolve();
      },
      narrowRelease: () => {
        order.push("narrow");
        return Promise.resolve();
      },
    },
  });
  try {
    assertEquals(await effects.adoptLeaderRelease(), true);
    assertEquals(order, ["apply", "narrow", "apply", "narrow"]);
  } finally {
    await effects.stop();
  }
});

Deno.test("ServeCommitEffects: a release refused before the follower knew its leader's fence is adopted at the next grant commit, not rebuilt past", async () => {
  const { store, calls, effects, takeover } = releaseSetup({
    head: { fence: 8 },
  });
  try {
    store.landStamped(RELEASE, { fence: 8 });
    await pass(store, effects);
    assertEquals(calls.applied, 0);
    // now it learns the new leader's fence; the leader then writes a held grant
    takeover(8);
    store.landStamped(GRANT, { fence: 8 });
    await pass(store, effects);
    assertEquals(calls, { policy: 0, applied: 1, narrowed: 1 });
    assertEquals(effects.followsLeaderRelease(), true);
  } finally {
    await effects.stop();
  }
});

function standingSetup(
  options: {
    failPolicy?: () => boolean;
    scheduleRetry?: ServeCommitEffectsDeps["scheduleRetry"];
  } = {},
) {
  const store = fakeSource();
  const calls = { policy: 0, integrations: 0, delegations: 0, config: 0 };
  let settling = false;
  let moving: "resets" | "handle" | undefined;
  let resets = 0;
  let handle: object = {};
  let led = false;
  const effects = new ServeCommitEffects({
    source: store.source,
    reloadPolicy: () => {
      calls.policy++;
      return options.failPolicy?.()
        ? Promise.reject(new Error("unreadable"))
        : Promise.resolve();
    },
    reloadIntegrations: () => {
      calls.integrations++;
      return Promise.resolve();
    },
    reloadDelegations: () => {
      calls.delegations++;
      return Promise.resolve();
    },
    checkConfig: () => calls.config++,
    isFollower: () => true,
    // moving: every read sees a reset or a reopened handle since the last
    standing: () => {
      if (led) return undefined;
      if (moving === "resets") resets++;
      if (moving === "handle") handle = {};
      return { settling, handle, resets };
    },
    scheduleRetry: options.scheduleRetry,
  });
  effects.start();
  return {
    store,
    calls,
    effects,
    settle(value: boolean) {
      settling = value;
    },
    move(kind: "resets" | "handle" | undefined) {
      moving = kind;
    },
    lead() {
      led = true;
    },
  };
}

const grantPartition = () =>
  partitionOf({ kind: "model", type: ModelType.create("swamp/grant"), id: ID });

Deno.test("ServeCommitEffects: a pass that read a settling read model leaves the policy suspect and unknown, and the next pass reloads every effect though no commit landed", async () => {
  const { store, calls, effects, settle } = standingSetup();
  try {
    settle(true);
    store.land(grantPartition());
    effects.poke();
    await waitFor(() => calls.policy === 1, "the grant pass ran");
    await effects.settled();
    assertEquals(effects.policySuspect(), true);
    assertEquals(effects.policyKnown(), false);

    settle(false);
    const before = { ...calls };
    effects.poke();
    await waitFor(
      () => !effects.policySuspect(),
      "a clean pass clears the suspicion",
    );
    await effects.settled();
    assertEquals(calls.policy > before.policy, true, "the policy reloaded");
    assertEquals(calls.integrations > before.integrations, true);
    assertEquals(calls.delegations > before.delegations, true);
    assertEquals(calls.config > before.config, true);
    assertEquals(effects.policyKnown(), true);
  } finally {
    await effects.stop();
  }
});

Deno.test("ServeCommitEffects: a reset that begins and ends within one pass, or a reopened handle, makes the pass suspect", async () => {
  for (const kind of ["resets", "handle"] as const) {
    const { store, calls, effects, move } = standingSetup();
    try {
      move(kind);
      store.land(grantPartition());
      effects.poke();
      await waitFor(() => calls.policy === 1, "the grant pass ran");
      await effects.settled();
      assertEquals(effects.policySuspect(), true, kind);
    } finally {
      await effects.stop();
    }
  }
});

Deno.test("ServeCommitEffects: a read model that stays settled never forces a reload", async () => {
  const { store, calls, effects } = standingSetup();
  try {
    store.land(
      partitionOf({
        kind: "model",
        type: ModelType.create("swamp/integration"),
        id: ID,
      }),
    );
    effects.poke();
    await waitFor(() => calls.integrations === 1, "the directory reloaded");
    await effects.settled();
    assertEquals(calls.policy, 0);
    assertEquals(effects.policySuspect(), false);
  } finally {
    await effects.stop();
  }
});

Deno.test("ServeCommitEffects: a node that stops being a follower is no longer suspect, and its next commit reloads only that commit's effect", async () => {
  const { store, calls, effects, settle, lead } = standingSetup();
  try {
    settle(true);
    store.land(grantPartition());
    effects.poke();
    await waitFor(() => calls.policy === 1, "the grant pass ran");
    await effects.settled();
    assertEquals(effects.policySuspect(), true);

    lead();
    effects.poke();
    await waitFor(() => !effects.policySuspect(), "the suspicion clears");
    await effects.settled();
    const before = { ...calls };
    store.land(
      partitionOf({
        kind: "model",
        type: ModelType.create("swamp/integration"),
        id: ID,
      }),
    );
    effects.poke();
    await waitFor(
      () => calls.integrations > before.integrations,
      "the integration commit applied",
    );
    await effects.settled();
    assertEquals(calls.delegations, before.delegations);
    assertEquals(calls.config, before.config);
  } finally {
    await effects.stop();
  }
});

function fakeRetries() {
  const armed: { ms: number; fire: () => void; done: boolean }[] = [];
  return {
    armed,
    delays: () => armed.map((entry) => entry.ms),
    schedule(fire: () => void, ms: number) {
      const entry = { ms, fire, done: false };
      armed.push(entry);
      return () => {
        entry.done = true;
      };
    },
    fire() {
      const pending = armed.filter((entry) => !entry.done);
      assertEquals(pending.length, 1, "one retry pending");
      pending[0].done = true;
      pending[0].fire();
    },
  };
}

async function suspectFollower(
  options: Parameters<typeof standingSetup>[0],
) {
  const setup = standingSetup(options);
  setup.settle(true);
  setup.store.land(grantPartition());
  setup.effects.poke();
  await waitFor(() => setup.calls.policy === 1, "the grant pass ran");
  await setup.effects.settled();
  assertEquals(setup.effects.policySuspect(), true);
  return setup;
}

Deno.test("ServeCommitEffects: a held follower whose retried reload fails retries it again with no new commit, and is released once it succeeds (swamp-club#5223)", async () => {
  let failures = 0;
  const { calls, effects, settle } = await suspectFollower({
    failPolicy: () => failures-- > 0,
  });
  try {
    settle(false);
    failures = 1;
    await waitFor(
      () => !effects.policySuspect(),
      "the follower is released after the failed retry",
    );
    await effects.settled();
    assertEquals(
      calls.policy,
      3,
      "the grant pass, the failed retry, the retry after it",
    );
    assertEquals(effects.policyKnown(), true);
  } finally {
    await effects.stop();
  }
});

Deno.test("ServeCommitEffects: consecutive failed reloads of a held follower back off, doubling to a cap (swamp-club#5223)", async () => {
  const retries = fakeRetries();
  let fail = false;
  const { calls, effects, settle } = await suspectFollower({
    failPolicy: () => fail,
    scheduleRetry: retries.schedule,
  });
  fail = true;
  try {
    settle(false);
    for (let failure = 1; failure <= 7; failure++) {
      retries.fire();
      await effects.settled();
      assertEquals(calls.policy, 1 + failure, "one reload per retry");
      assertEquals(effects.policySuspect(), true);
    }
    assertEquals(retries.delays(), [
      1_000,
      1_000,
      2_000,
      4_000,
      8_000,
      16_000,
      30_000,
      30_000,
    ]);
  } finally {
    await effects.stop();
  }
});

Deno.test("ServeCommitEffects: a successful pass resets the backoff, and one that read while still settling keeps the follower held (swamp-club#5223)", async () => {
  const retries = fakeRetries();
  let fail = false;
  const { calls, effects, settle } = await suspectFollower({
    failPolicy: () => fail,
    scheduleRetry: retries.schedule,
  });
  try {
    fail = true;
    for (let failure = 0; failure < 3; failure++) {
      retries.fire();
      await effects.settled();
    }
    assertEquals(retries.delays(), [1_000, 1_000, 2_000, 4_000]);

    fail = false;
    retries.fire();
    await effects.settled();
    assertEquals(effects.policySuspect(), true, "still settling");
    assertEquals(retries.delays().at(-1), 1_000, "the backoff was reset");

    fail = true;
    retries.fire();
    await effects.settled();
    assertEquals(retries.delays().at(-1), 1_000, "the first failure again");

    fail = false;
    settle(false);
    const reloads = calls.policy;
    retries.fire();
    await effects.settled();
    assertEquals(calls.policy, reloads + 1);
    assertEquals(effects.policySuspect(), false);
    assertEquals(retries.armed.every((entry) => entry.done), true);
  } finally {
    await effects.stop();
  }
});

Deno.test("ServeCommitEffects.stop: cancels a retry pending after a failed reload, and a retry that fires late reloads nothing (swamp-club#5223)", async () => {
  const retries = fakeRetries();
  let fail = false;
  const { calls, effects, settle } = await suspectFollower({
    failPolicy: () => fail,
    scheduleRetry: retries.schedule,
  });
  fail = true;
  settle(false);
  retries.fire();
  await effects.settled();
  assertEquals(calls.policy, 2);
  const pending = retries.armed.at(-1)!;
  assertEquals(pending.done, false);

  await effects.stop();
  assertEquals(pending.done, true, "stop cancelled the retry");
  pending.fire();
  await effects.settled();
  assertEquals(calls.policy, 2);
});
