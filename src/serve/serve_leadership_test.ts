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

import { configure, type LogRecord, reset } from "@logtape/logtape";
import { assert, assertEquals } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import type { ControlPlaneStore } from "../domain/datastore/control_plane_store.ts";
import {
  parseServeLeader,
  serializeServeLeader,
  SERVE_LEADER_KEY,
  type ServeLeader,
} from "../domain/datastore_v3/serve_leader.ts";
import {
  SERVE_WRITER_LEASE_TTL_MS,
  WRITER_LEASE_CLOCK_SKEW_MS,
} from "../domain/datastore_v3/writer_lease.ts";
import { initializeLogging } from "../infrastructure/logging/logger.ts";
import { v3WriterLeaseExpiresAt } from "../infrastructure/datastore_v3/v3_writer_lock.ts";
import { plantV3WriterLease } from "../infrastructure/datastore_v3/v3_writer_lock_test_helpers.ts";
import {
  findSpan,
  isChildOf,
  withCapturedSpans,
} from "../infrastructure/tracing/span_test_helpers.ts";
import {
  AWAIT_NEW_LEADER_MS,
  type FollowerCopyFeed,
  type LeadershipLease,
  ServeLeadership,
  SILENCE_RENEWAL_RECHECK_MS,
  SILENCE_RESTORE_WINDOW_MS,
  withLeadStepSpan,
} from "./serve_leadership.ts";
import { COMMIT_FEED_HEARTBEAT_MS } from "./handlers/commit_feed_handlers.ts";
import { FOLLOWER_FEED_SILENCE_MS, FollowerFeed } from "./follower_feed.ts";
import type { LeaderLink } from "./leader_link.ts";

await initializeLogging({});

function memoryStore(): ControlPlaneStore & { data: Map<string, Uint8Array> } {
  const data = new Map<string, Uint8Array>();
  return {
    data,
    get: (key) => Promise.resolve(data.get(key) ?? null),
    put: (key, value) => {
      data.set(key, value);
      return Promise.resolve();
    },
    delete: (key) => {
      data.delete(key);
      return Promise.resolve();
    },
    list: (prefix) =>
      Promise.resolve([...data.keys()].filter((key) => key.startsWith(prefix))),
  };
}

class FakeLease implements LeadershipLease {
  hold: { fence: number; lost: boolean } | undefined;
  free: number | undefined;
  takes = 0;
  current: number | "unreadable" | undefined;
  /** the holder's computed expiry; with freeFrom, take wins once it passes */
  expiry: number | undefined;
  freeFrom: { at: number; fence: number } | undefined;
  holdsCurrent = () => this.hold !== undefined && !this.hold.lost;
  expiresAt = (): Promise<number | undefined> => Promise.resolve(this.expiry);
  currentFence = (): Promise<number | undefined> =>
    this.current === "unreadable"
      ? Promise.reject(new Error("lease unreadable"))
      : Promise.resolve(this.current ?? this.hold?.fence);
  fence = () => this.hold?.fence;
  lostListeners = new Set<() => void>();
  onLost = (listener: () => void): () => void => {
    this.lostListeners.add(listener);
    return () => this.lostListeners.delete(listener);
  };
  lose(): void {
    if (this.hold !== undefined) this.hold.lost = true;
    for (const listener of [...this.lostListeners]) listener();
  }
  take = (): Promise<"writer" | "follower"> => {
    this.takes++;
    if (this.freeFrom !== undefined && Date.now() > this.freeFrom.at) {
      this.free = this.freeFrom.fence;
      this.freeFrom = undefined;
    }
    if (this.free === undefined) return Promise.resolve("follower");
    this.hold = { fence: this.free, lost: false };
    this.free = undefined;
    return Promise.resolve("writer");
  };
}

class FakeFeed implements FollowerCopyFeed {
  current_ = false;
  followed: (string | undefined)[] = [];
  stops = 0;
  current = () => this.current_;
  staleReason = () => this.current_ ? undefined : "stale in the test";
  follow = (leader: { instanceId: string } | undefined) => {
    this.followed.push(leader?.instanceId);
  };
  stop = () => {
    this.stops++;
    return Promise.resolve();
  };
}

function setup(
  options: {
    now?: () => number;
    feed?: FollowerCopyFeed;
    trust?: (leader: ServeLeader) => Promise<boolean>;
    prove?: (leader: ServeLeader) => Promise<string | undefined>;
    copyTrails?: () => boolean;
    refreshFails?: boolean;
  } = {},
) {
  const lease = new FakeLease();
  const store = memoryStore();
  const events: string[] = [];
  const leadership = new ServeLeadership({
    instanceId: "me",
    address: "http://10.0.0.1:9090",
    lease,
    store,
    refreshCopy: () => {
      events.push("refresh");
      return options.refreshFails === true
        ? Promise.reject(new Error("storage is down"))
        : Promise.resolve();
    },
    ...(options.copyTrails !== undefined
      ? { copyTrails: options.copyTrails }
      : {}),
    onLead: () => {
      events.push("lead");
      return Promise.resolve();
    },
    onLostLead: () => {
      events.push("lost");
      return Promise.resolve();
    },
    tickMs: 3_600_000,
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.feed !== undefined ? { feed: options.feed } : {}),
    ...(options.trust !== undefined ? { trust: options.trust } : {}),
    ...(options.prove !== undefined ? { prove: options.prove } : {}),
  });
  return { lease, store, events, leadership };
}

function recorded(store: { data: Map<string, Uint8Array> }) {
  const data = store.data.get(SERVE_LEADER_KEY);
  return data === undefined ? undefined : parseServeLeader(data);
}

Deno.test("ServeLeadership: a node that took the lease leads and records itself", async () => {
  const { lease, store, events, leadership } = setup();
  lease.hold = { fence: 4, lost: false };
  await leadership.start("writer");
  try {
    assertEquals(leadership.role, "leader");
    assertEquals(events, ["lead"]);
    assertEquals(recorded(store)?.instanceId, "me");
    assertEquals(recorded(store)?.fence, 4);
    assertEquals(recorded(store)?.address, "http://10.0.0.1:9090");
    assertEquals(leadership.isStale(), false);
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership: a follower refreshes, names the leader, and takes over once the lease is free", async () => {
  const { lease, store, events, leadership } = setup();
  await store.put(
    SERVE_LEADER_KEY,
    serializeServeLeader({
      instanceId: "other",
      fence: 2,
      since: new Date().toISOString(),
    }),
  );
  await leadership.start("follower");
  try {
    assertEquals(leadership.role, "follower");
    assertEquals(leadership.leader()?.instanceId, "other");
    await leadership.tick();
    assertEquals(events, ["refresh"]);
    assertEquals(lease.takes, 1);
    lease.free = 3;
    await leadership.tick();
    assertEquals(leadership.role, "leader");
    assertEquals(events, ["refresh", "lead"]);
    assertEquals(recorded(store)?.instanceId, "me");
    assertEquals(recorded(store)?.fence, 3);
    assertEquals(leadership.leader()?.instanceId, "me");
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership: a leader whose lease is taken over stops once, and never follows or takes the lease itself", async () => {
  const { lease, events, leadership } = setup();
  lease.hold = { fence: 5, lost: false };
  await leadership.start("writer");
  try {
    lease.hold.lost = true;
    await leadership.tick();
    assertEquals(events, ["lead", "lost"]);
    lease.free = 9;
    await leadership.tick();
    await leadership.tick();
    assertEquals(events, ["lead", "lost"]);
    assertEquals(lease.takes, 0);
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership: a leader stops as soon as its lease reports lost, not on the next tick", async () => {
  const { lease, events, leadership } = setup();
  lease.hold = { fence: 5, lost: false };
  await leadership.start("writer");
  try {
    lease.lose();
    await waitFor(
      () => leadership.role === "follower",
      "the leader to give up its role",
      { timeoutMs: 2_000 },
    );
    await leadership.lostLeadHandled();
    assertEquals(events, ["lead", "lost"]);
    assertEquals(lease.takes, 0);
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership: a lease lost while a tick is in flight is checked again once that tick ends", async () => {
  let block: PromiseWithResolvers<void> | undefined;
  const { lease, events, leadership } = setup({
    prove: async () => {
      await block?.promise;
      return "proof";
    },
  });
  lease.hold = { fence: 5, lost: false };
  await leadership.start("writer");
  try {
    block = Promise.withResolvers<void>();
    const inFlight = leadership.tick();
    lease.lose();
    block.resolve();
    await inFlight;
    await waitFor(
      () => leadership.role === "follower",
      "the leader to give up its role",
      { timeoutMs: 2_000 },
    );
    await leadership.lostLeadHandled();
    assertEquals(events, ["lead", "lost"]);
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership.leadLost: a hold lost while its retake may still win it back keeps the leader ready; once the hold reports it lost, the leader is not ready and gives up the lead", async () => {
  const { lease, events, leadership } = setup();
  assertEquals(leadership.leadLost(), false);
  lease.hold = { fence: 5, lost: false };
  await leadership.start("writer");
  try {
    assertEquals(leadership.leadLost(), false);
    // lost but retaking: a readiness probe neither reports it nor acts on it
    lease.hold.lost = true;
    assertEquals(leadership.leadLost(), false);
    await Promise.resolve();
    assertEquals(leadership.role, "leader");
    assertEquals(events, ["lead"]);
    lease.hold.lost = false;
    assertEquals(leadership.leadLost(), false);
    // the hold gave up: reported at once, and the lead is given up
    lease.lose();
    assertEquals(leadership.leadLost(), true);
    await waitFor(
      () => leadership.role === "follower",
      "the leader to give up its role",
      { timeoutMs: 2_000 },
    );
    await leadership.lostLeadHandled();
    assertEquals(events, ["lead", "lost"]);
    assertEquals(leadership.leadLost(), true);
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership: a node takes the follower's gates down only once its leader work is done", async () => {
  const lease = new FakeLease();
  let roleDuringLead: string | undefined;
  const leadership: ServeLeadership = new ServeLeadership({
    instanceId: "me",
    lease,
    store: memoryStore(),
    refreshCopy: () => Promise.resolve(),
    onLead: () => {
      roleDuringLead = leadership.role;
      return Promise.resolve();
    },
    onLostLead: () => Promise.resolve(),
    tickMs: 3_600_000,
  });
  await leadership.start("follower");
  try {
    lease.free = 2;
    await leadership.tick();
    assertEquals(roleDuringLead, "follower");
    assertEquals(leadership.role, "leader");
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership: a follower that takes the lease aborts its forwards to the old leader before its leader work, and again before its role changes", async () => {
  const lease = new FakeLease();
  const feed = new FakeFeed();
  const events: string[] = [];
  const leadership: ServeLeadership = new ServeLeadership({
    instanceId: "me",
    lease,
    store: memoryStore(),
    feed: {
      current: () => true,
      staleReason: () => undefined,
      follow: feed.follow,
      stop: () => {
        events.push(`feed-stop:${leadership.role}`);
        return Promise.resolve();
      },
    },
    refreshCopy: () => Promise.resolve(),
    abortForwards: () => {
      events.push(`abort:${leadership.role}`);
    },
    onLead: () => {
      events.push(`lead:${leadership.role}`);
      return Promise.resolve();
    },
    onLostLead: () => Promise.resolve(),
    tickMs: 3_600_000,
  });
  await leadership.start("follower");
  try {
    await leadership.tick();
    assertEquals(events, []);
    lease.free = 2;
    await leadership.tick();
    assertEquals(events, [
      "abort:follower",
      "feed-stop:follower",
      "lead:follower",
      "abort:follower",
    ]);
    assertEquals(leadership.role, "leader");
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership: onLed runs once the promoted node's role is leader", async () => {
  const lease = new FakeLease();
  const roles: string[] = [];
  const leadership: ServeLeadership = new ServeLeadership({
    instanceId: "me",
    lease,
    store: memoryStore(),
    refreshCopy: () => Promise.resolve(),
    onLead: () => {
      roles.push(`lead:${leadership.role}`);
      return Promise.resolve();
    },
    onLed: () => {
      roles.push(`led:${leadership.role}`);
      return Promise.reject(new Error("led work failed"));
    },
    onLostLead: () => Promise.resolve(),
    tickMs: 3_600_000,
  });
  await leadership.start("follower");
  try {
    lease.free = 2;
    await leadership.tick();
    assertEquals(roles, ["lead:follower", "led:leader"]);
    assertEquals(leadership.role, "leader");
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership: onLed is not called for a lead taken at boot", async () => {
  const lease = new FakeLease();
  lease.hold = { fence: 8, lost: false };
  let led = 0;
  const booted = new ServeLeadership({
    instanceId: "boot",
    lease,
    store: memoryStore(),
    refreshCopy: () => Promise.resolve(),
    onLead: () => Promise.resolve(),
    onLed: () => {
      led++;
      return Promise.resolve();
    },
    onLostLead: () => Promise.resolve(),
    tickMs: 3_600_000,
  });
  await booted.start("writer");
  try {
    assertEquals(led, 0);
  } finally {
    await booted.stop();
  }
});

Deno.test("ServeLeadership: a leader rewrites its record when its fence moves", async () => {
  const { lease, store, leadership } = setup();
  lease.hold = { fence: 8, lost: false };
  await leadership.start("writer");
  try {
    lease.hold = { fence: 9, lost: false };
    await leadership.tick();
    assertEquals(recorded(store)?.fence, 9);
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership: a follower's copy goes stale once it misses refreshes for the bound", async () => {
  let now = 1_000_000;
  const { lease, leadership } = setup({ now: () => now });
  await leadership.start("follower");
  try {
    assertEquals(leadership.isStale(), false);
    now += 30_001;
    assertEquals(leadership.isStale(), true);
    await leadership.tick();
    assertEquals(leadership.isStale(), false);
    assertEquals(lease.takes, 1);
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership: its own old record names no leader to it as a follower", async () => {
  const { store, leadership } = setup();
  await store.put(
    SERVE_LEADER_KEY,
    serializeServeLeader({
      instanceId: "me",
      fence: 1,
      since: new Date().toISOString(),
    }),
  );
  await leadership.start("follower");
  try {
    assertEquals(leadership.leader(), undefined);
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership: a node that took the lease at boot leads while its record is still being written", async () => {
  const lease = new FakeLease();
  lease.hold = { fence: 3, lost: false };
  const store = memoryStore();
  const put = Promise.withResolvers<void>();
  let roleDuringPut: string | undefined;
  const leadership: ServeLeadership = new ServeLeadership({
    instanceId: "me",
    lease,
    store: {
      ...store,
      put: async (key, data) => {
        roleDuringPut = leadership.role;
        staleDuringPut = leadership.isStale();
        await put.promise;
        await store.put(key, data);
      },
    },
    refreshCopy: () => Promise.resolve(),
    onLead: () => Promise.resolve(),
    onLostLead: () => Promise.resolve(),
    tickMs: 3_600_000,
  });
  let staleDuringPut: boolean | undefined;
  const starting = leadership.start("writer");
  await Promise.resolve();
  put.resolve();
  await starting;
  try {
    assertEquals(roleDuringPut, "leader");
    assertEquals(staleDuringPut, false);
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership: a lost-lead handler that stops the leadership, as serve's shutdown does, never deadlocks", async () => {
  const lease = new FakeLease();
  lease.hold = { fence: 2, lost: false };
  let stopped = false;
  const leadership: ServeLeadership = new ServeLeadership({
    instanceId: "me",
    lease,
    store: memoryStore(),
    refreshCopy: () => Promise.resolve(),
    onLead: () => Promise.resolve(),
    onLostLead: async () => {
      // Serve's shutdown drains and stops other services first.
      await new Promise((resolve) => setTimeout(resolve, 0));
      await leadership.stop();
      stopped = true;
    },
    tickMs: 3_600_000,
  });
  await leadership.start("writer");
  lease.hold.lost = true;
  await leadership.tick();
  await leadership.lostLeadHandled();
  assertEquals(stopped, true);
  assertEquals(leadership.role, "follower");
});

Deno.test("ServeLeadership: a node whose leader record cannot be written does not lead yet, and tries again", async () => {
  const lease = new FakeLease();
  const store = memoryStore();
  let failPuts = 1;
  const leads: string[] = [];
  const leadership = new ServeLeadership({
    instanceId: "me",
    lease,
    store: {
      ...store,
      put: (key, data) => {
        if (failPuts > 0) {
          failPuts--;
          return Promise.reject(new Error("bucket unavailable"));
        }
        return store.put(key, data);
      },
    },
    refreshCopy: () => Promise.resolve(),
    onLead: () => {
      leads.push("lead");
      return Promise.resolve();
    },
    onLostLead: () => Promise.resolve(),
    tickMs: 3_600_000,
  });
  await leadership.start("follower");
  try {
    lease.free = 4;
    await leadership.tick();
    assertEquals(leadership.role, "follower");
    assertEquals(leads, []);
    const takesBefore = lease.takes;
    await leadership.tick();
    assertEquals(lease.takes, takesBefore);
    assertEquals(leadership.role, "leader");
    assertEquals(leads, ["lead"]);
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership: a follower whose commit feed is current restores nothing; one whose feed stopped restores and follows again", async () => {
  const feed = new FakeFeed();
  const { store, events, leadership } = setup({ feed });
  await store.put(
    SERVE_LEADER_KEY,
    serializeServeLeader({
      instanceId: "other",
      fence: 2,
      address: "http://10.0.0.2:9090",
      since: new Date().toISOString(),
    }),
  );
  await leadership.start("follower");
  try {
    assertEquals(feed.followed, ["other"]);
    feed.current_ = true;
    await leadership.tick();
    assertEquals(events, []);
    feed.current_ = false;
    await leadership.tick();
    assertEquals(events, ["refresh"]);
    assertEquals(feed.followed, ["other", "other"]);
  } finally {
    await leadership.stop();
  }
  assertEquals(feed.stops, 2);
});

Deno.test("ServeLeadership: taking the lead stops following the feed", async () => {
  const feed = new FakeFeed();
  const { lease, leadership } = setup({ feed });
  await leadership.start("follower");
  try {
    lease.free = 4;
    await leadership.tick();
    assertEquals(leadership.role, "leader");
    assertEquals(feed.stops, 1);
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership.markRefreshed: keeps a follower fresh between ticks, and a leader is never stale", async () => {
  let now = 0;
  const { leadership } = setup({ now: () => now });
  await leadership.start("follower");
  try {
    now = 25_000;
    leadership.markRefreshed();
    now = 50_000;
    assertEquals(leadership.isStale(), false);
    now = 56_000;
    assertEquals(leadership.isStale(), true);
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership: a leader record without the team's proof names the leader but not its address", async () => {
  const { lease, store, leadership } = setup({
    trust: (leader) => Promise.resolve(leader.proof === "good"),
  });
  lease.current = 2;
  const record = {
    instanceId: "other",
    fence: 2,
    address: "https://somewhere.example",
    since: new Date().toISOString(),
  };
  await store.put(SERVE_LEADER_KEY, serializeServeLeader(record));
  await leadership.start("follower");
  try {
    assertEquals(leadership.leader()?.instanceId, "other");
    assertEquals(leadership.leader()?.address, undefined);
    await store.put(
      SERVE_LEADER_KEY,
      serializeServeLeader({ ...record, proof: "good" }),
    );
    await leadership.tick();
    assertEquals(leadership.leader()?.address, "https://somewhere.example");
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership: a leader signs the record it writes", async () => {
  const { lease, store, leadership } = setup({
    prove: (leader) => Promise.resolve(`signed:${leader.fence}`),
  });
  lease.free = 5;
  await leadership.start("follower");
  try {
    await leadership.tick();
    assertEquals(recorded(store)?.proof, "signed:5");
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership: a leader signs its record again once its proof changes, and still writes it when signing fails", async () => {
  let key = "k1";
  let failing = true;
  const { lease, store, leadership } = setup({
    prove: (leader) =>
      failing
        ? Promise.reject(new Error("vault down"))
        : Promise.resolve(`${key}:${leader.fence}`),
  });
  lease.free = 5;
  await leadership.start("follower");
  try {
    await leadership.tick();
    assertEquals(recorded(store)?.instanceId, "me");
    assertEquals(recorded(store)?.proof, undefined);
    failing = false;
    await leadership.tick();
    assertEquals(recorded(store)?.proof, "k1:5");
    key = "k2";
    await leadership.tick();
    assertEquals(recorded(store)?.proof, "k2:5");
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership: a signed record from an older fence, written back after a takeover, gets nothing forwarded to its address", async () => {
  const { lease, store, leadership } = setup({
    trust: () => Promise.resolve(true),
  });
  const record = (fence: number, address: string) =>
    serializeServeLeader({
      instanceId: `leader-${fence}`,
      fence,
      address,
      since: new Date().toISOString(),
      proof: "signed",
    });
  lease.current = 4;
  await store.put(SERVE_LEADER_KEY, record(4, "https://new.example"));
  await leadership.start("follower");
  try {
    assertEquals(leadership.leader()?.address, "https://new.example");
    await store.put(SERVE_LEADER_KEY, record(3, "https://old.example"));
    await leadership.tick();
    assertEquals(leadership.leader()?.instanceId, "leader-3");
    assertEquals(leadership.leader()?.address, undefined);
    lease.current = 5;
    await store.put(SERVE_LEADER_KEY, record(4, "https://new.example"));
    await leadership.tick();
    assertEquals(leadership.leader()?.address, undefined);
    await store.put(SERVE_LEADER_KEY, record(5, "https://next.example"));
    await leadership.tick();
    assertEquals(leadership.leader()?.address, "https://next.example");
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership: a lease fence that cannot be read forwards nothing", async () => {
  const { lease, store, leadership } = setup({
    trust: () => Promise.resolve(true),
  });
  lease.current = "unreadable";
  await store.put(
    SERVE_LEADER_KEY,
    serializeServeLeader({
      instanceId: "other",
      fence: 2,
      address: "https://somewhere.example",
      since: new Date().toISOString(),
      proof: "signed",
    }),
  );
  await leadership.start("follower");
  try {
    assertEquals(leadership.leader()?.instanceId, "other");
    assertEquals(leadership.leader()?.address, undefined);
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership: a feed that is not current is stopped before the restore runs (swamp-club#4148)", async () => {
  const order: string[] = [];
  const feed: FollowerCopyFeed = {
    current: () => false,
    staleReason: () => "stale in the test",
    follow: () => order.push("follow"),
    stop: () => {
      order.push("stop");
      return Promise.resolve();
    },
  };
  const lease = new FakeLease();
  const leadership = new ServeLeadership({
    instanceId: "me",
    lease,
    store: memoryStore(),
    feed,
    refreshCopy: () => {
      order.push("refresh");
      return Promise.resolve();
    },
    onLead: () => Promise.resolve(),
    onLostLead: () => Promise.resolve(),
    tickMs: 3_600_000,
  });
  await leadership.start("follower");
  try {
    order.length = 0;
    await leadership.tick();
    assertEquals(order, ["stop", "refresh", "follow"]);
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership: a restore that replaces the feed logs why the feed was not current (swamp-club#4981)", async () => {
  const records: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => records.push(record) },
    loggers: [
      {
        category: ["serve", "leadership"],
        lowestLevel: "info",
        sinks: ["capture"],
      },
      { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
    ],
    reset: true,
  });
  try {
    const feed = new FakeFeed();
    const leadership = new ServeLeadership({
      instanceId: "me",
      lease: new FakeLease(),
      store: memoryStore(),
      feed,
      refreshCopy: () => Promise.resolve(),
      onLead: () => Promise.resolve(),
      onLostLead: () => Promise.resolve(),
      tickMs: 3_600_000,
    });
    await leadership.start("follower");
    try {
      records.length = 0;
      await leadership.tick();
    } finally {
      await leadership.stop();
    }
  } finally {
    await reset();
    await initializeLogging({});
  }
  const restores = records
    .map((record) => record.message.map(String).join(""))
    .filter((message) => message.startsWith("Restoring this node's copy"));
  assertEquals(restores, [
    "Restoring this node's copy instead of following the leader's commit feed: stale in the test",
  ]);
});

Deno.test("ServeLeadership.stop: a promotion in flight sees the stop and never takes the leader role (swamp-club#4327)", async () => {
  const lease = new FakeLease();
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let stoppedSeen: boolean | undefined;
  let led = false;
  const leadership: ServeLeadership = new ServeLeadership({
    instanceId: "me",
    lease,
    store: memoryStore(),
    refreshCopy: () => Promise.resolve(),
    onLead: async (stopped) => {
      entered.resolve();
      await gate.promise;
      stoppedSeen = stopped();
    },
    onLed: () => {
      led = true;
      return Promise.resolve();
    },
    onLostLead: () => Promise.resolve(),
    tickMs: 3_600_000,
  });
  await leadership.start("follower");
  lease.free = 2;
  const ticking = leadership.tick();
  await entered.promise;
  const stopping = leadership.stop();
  gate.resolve();
  await ticking;
  await stopping;
  assertEquals(stoppedSeen, true);
  assertEquals(leadership.role, "follower");
  assertEquals(led, false);
});

Deno.test("ServeLeadership.stop: a stop while the leader record is written runs no promotion (swamp-club#4327)", async () => {
  const lease = new FakeLease();
  const store = memoryStore();
  const writing = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const put = store.put;
  store.put = async (key, value) => {
    writing.resolve();
    await gate.promise;
    return await put(key, value);
  };
  const events: string[] = [];
  const leadership = new ServeLeadership({
    instanceId: "me",
    lease,
    store,
    refreshCopy: () => Promise.resolve(),
    onLead: () => {
      events.push("lead");
      return Promise.resolve();
    },
    onLostLead: () => Promise.resolve(),
    tickMs: 3_600_000,
  });
  await leadership.start("follower");
  lease.free = 2;
  const ticking = leadership.tick();
  await writing.promise;
  const stopping = leadership.stop();
  gate.resolve();
  await ticking;
  await stopping;
  assertEquals(events, []);
  assertEquals(leadership.role, "follower");
});

Deno.test("ServeLeadership.stop: a follower stopped during its restore follows no feed after it (swamp-club#4327)", async () => {
  const lease = new FakeLease();
  const feed = new FakeFeed();
  const restoring = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let restores = 0;
  const leadership = new ServeLeadership({
    instanceId: "me",
    lease,
    store: memoryStore(),
    feed,
    refreshCopy: async () => {
      restores++;
      restoring.resolve();
      await gate.promise;
    },
    onLead: () => Promise.resolve(),
    onLostLead: () => Promise.resolve(),
    tickMs: 3_600_000,
  });
  await leadership.start("follower");
  const followedAtStart = feed.followed.length;
  const ticking = leadership.tick();
  await restoring.promise;
  const stopping = leadership.stop();
  gate.resolve();
  await ticking;
  await stopping;
  assertEquals(restores, 1);
  assertEquals(feed.followed.length, followedAtStart);
});

Deno.test("ServeLeadership.leadUnconfirmed: a leader whose lease the store has not confirmed is unconfirmed; a follower, or a lease that cannot tell, never is", async () => {
  const { lease, leadership } = setup();
  assertEquals(leadership.leadUnconfirmed(), false);
  lease.hold = { fence: 4, lost: false };
  await leadership.start("writer");
  try {
    // a lease without the check is taken as confirmed
    assertEquals(leadership.leadUnconfirmed(), false);
    let confirmed = false;
    (lease as LeadershipLease & { confirmed?: () => boolean }).confirmed = () =>
      confirmed;
    assertEquals(leadership.leadUnconfirmed(), true);
    confirmed = true;
    assertEquals(leadership.leadUnconfirmed(), false);
  } finally {
    await leadership.stop();
  }
});

/** a follower refresh that runs until its signal aborts it, as a long restore does */
function hangingRefresh() {
  const state = {
    calls: 0,
    aborted: 0,
    started: Promise.withResolvers<void>(),
  };
  const ended = Promise.withResolvers<void>();
  const refreshCopy = async (signal?: AbortSignal): Promise<void> => {
    state.calls++;
    state.started.resolve();
    const aborted = new Promise<void>((done) =>
      signal?.addEventListener("abort", () => done(), { once: true })
    );
    await Promise.race([aborted, ended.promise]);
    if (signal?.aborted === true) {
      state.aborted++;
      throw signal.reason;
    }
  };
  return { state, refreshCopy, end: () => ended.resolve() };
}

Deno.test("ServeLeadership: a follower's refresh still running when the holder's lease lapses runs to its end, and the lease is taken after it", async () => {
  const lease = new FakeLease();
  const feed = new FakeFeed();
  const refresh = hangingRefresh();
  const leadership = new ServeLeadership({
    instanceId: "me",
    lease,
    store: memoryStore(),
    feed,
    refreshCopy: refresh.refreshCopy,
    onLead: () => Promise.resolve(),
    onLostLead: () => Promise.resolve(),
    tickMs: 3_600_000,
  });
  await leadership.start("follower");
  try {
    const expiry = Date.now() + 100;
    lease.expiry = expiry;
    lease.freeFrom = { at: expiry, fence: 3 };
    const ticking = leadership.tick();
    await waitFor(() => Date.now() > expiry + 500, "the lease to lapse");
    assertEquals([refresh.state.calls, refresh.state.aborted], [1, 0]);
    assertEquals(lease.takes, 1);
    refresh.end();
    await ticking;
    assertEquals(leadership.role, "follower");
    await leadership.tick();
    assertEquals(leadership.role, "leader");
    assertEquals(lease.takes, 2);
  } finally {
    refresh.end();
    await leadership.stop();
  }
});

Deno.test("ServeLeadership: a follower tries the lease just after the holder's computed expiry when it comes before the next tick (swamp-club#4679)", async () => {
  const { lease, leadership } = setup();
  lease.expiry = Date.now() + 200;
  await leadership.start("follower");
  try {
    await waitFor(() => lease.takes >= 1, "a tick at the expiry", {
      timeoutMs: 5_000,
    });
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership: a lease that lapsed while a refresh ran is tried within the margin once it ends, not a whole tick later", async () => {
  const lease = new FakeLease();
  const refresh = hangingRefresh();
  const leadership = new ServeLeadership({
    instanceId: "me",
    lease,
    store: memoryStore(),
    refreshCopy: refresh.refreshCopy,
    onLead: () => Promise.resolve(),
    onLostLead: () => Promise.resolve(),
    tickMs: 3_600_000,
  });
  const expiry = Date.now() + 400;
  lease.expiry = expiry;
  lease.freeFrom = { at: expiry, fence: 3 };
  await leadership.start("follower");
  // a tick before the lapse: its take loses and its refresh outlasts the lapse
  const ticking = leadership.tick();
  try {
    await waitFor(() => refresh.state.calls === 1, "the refresh to start");
    assertEquals(lease.takes, 1);
    // past the tick scheduled at the expiry, which joins the one in flight
    await waitFor(() => Date.now() > expiry + 2_000, "the lease to lapse");
    refresh.end();
    await ticking;
    await waitFor(() => leadership.role === "leader", "the lease taken", {
      timeoutMs: 5_000,
    });
    assertEquals(lease.takes, 2);
  } finally {
    refresh.end();
    await leadership.stop();
  }
});

Deno.test("ServeLeadership: a follower ticks no slower than its tick when the holder's expiry is far off (swamp-club#4679)", async () => {
  const lease = new FakeLease();
  lease.expiry = Date.now() + 3_600_000;
  const leadership = new ServeLeadership({
    instanceId: "me",
    lease,
    store: memoryStore(),
    refreshCopy: () => Promise.resolve(),
    onLead: () => Promise.resolve(),
    onLostLead: () => Promise.resolve(),
    tickMs: 50,
  });
  await leadership.start("follower");
  try {
    await waitFor(() => lease.takes >= 2, "two ticks at the tick interval");
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership.stop: aborts a follower refresh in flight rather than waiting it out (swamp-club#4679)", async () => {
  const lease = new FakeLease();
  const refresh = hangingRefresh();
  const leadership = new ServeLeadership({
    instanceId: "me",
    lease,
    store: memoryStore(),
    refreshCopy: refresh.refreshCopy,
    onLead: () => Promise.resolve(),
    onLostLead: () => Promise.resolve(),
    tickMs: 3_600_000,
  });
  await leadership.start("follower");
  let stopped = false;
  try {
    const ticking = leadership.tick();
    await refresh.state.started.promise;
    const stopping = leadership.stop().then(() => {
      stopped = true;
    });
    await waitFor(() => stopped, "stop to return", { timeoutMs: 5_000 });
    await stopping;
    await ticking;
    assertEquals(refresh.state.aborted, 1);
    assertEquals(lease.takes, 1, "no take after a stop");
  } finally {
    refresh.end();
    await leadership.stop();
  }
});

Deno.test("ServeLeadership.stop: still waits for a take() in flight (swamp-club#4679)", async () => {
  const lease = new FakeLease();
  const taking = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<"writer" | "follower">();
  lease.take = () => {
    lease.takes++;
    taking.resolve();
    return gate.promise;
  };
  const leadership = new ServeLeadership({
    instanceId: "me",
    lease,
    store: memoryStore(),
    refreshCopy: () => Promise.resolve(),
    onLead: () => Promise.resolve(),
    onLostLead: () => Promise.resolve(),
    tickMs: 3_600_000,
  });
  await leadership.start("follower");
  const ticking = leadership.tick();
  await taking.promise;
  let stopped = false;
  const stopping = leadership.stop().then(() => {
    stopped = true;
  });
  // lets stop() reach the take it must wait for
  await Promise.resolve();
  assert(!stopped, "stop waits for the take");
  gate.resolve("follower");
  await ticking;
  await stopping;
  assert(stopped);
});

function withLeaderRecord(
  store: ControlPlaneStore,
  instanceId: string,
  fence: number,
): Promise<void> {
  return store.put(
    SERVE_LEADER_KEY,
    serializeServeLeader({
      instanceId,
      fence,
      since: new Date().toISOString(),
    }),
  );
}

Deno.test("ServeLeadership.leaderGoing: a follower tries the lease every second until it takes it, not a tick later", async () => {
  const { lease, store, leadership } = setup();
  await withLeaderRecord(store, "old", 2);
  await leadership.start("follower");
  try {
    leadership.leaderGoing();
    assert(leadership.awaitingNewLeader);
    await waitFor(() => lease.takes >= 2, "two tries on the fast cadence", {
      timeoutMs: 10_000,
    });
    lease.free = 3;
    await waitFor(() => leadership.role === "leader", "the lease taken", {
      timeoutMs: 10_000,
    });
    assertEquals(leadership.awaitingNewLeader, false);
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership.leaderGoing: a record naming a higher fence ends the wait", async () => {
  const { lease, store, leadership } = setup();
  await withLeaderRecord(store, "old", 2);
  await leadership.start("follower");
  try {
    leadership.leaderGoing();
    await leadership.tick();
    assert(leadership.awaitingNewLeader);
    await withLeaderRecord(store, "successor", 3);
    lease.current = 3;
    await leadership.tick();
    assertEquals(leadership.leader()?.instanceId, "successor");
    assertEquals(leadership.awaitingNewLeader, false);
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership.leaderGoing: the wait ends on its own once the bound passes", async () => {
  let now = Date.now();
  const { store, leadership } = setup({ now: () => now });
  await withLeaderRecord(store, "old", 2);
  await leadership.start("follower");
  try {
    leadership.leaderGoing();
    assert(leadership.awaitingNewLeader);
    now += AWAIT_NEW_LEADER_MS;
    assertEquals(leadership.awaitingNewLeader, false);
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership.leaderGoing: a leader ignores it", async () => {
  const { lease, leadership } = setup();
  lease.free = 1;
  await lease.take();
  await leadership.start("writer");
  try {
    leadership.leaderGoing();
    assertEquals(leadership.awaitingNewLeader, false);
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership.leaderGoing: a dropped feed back on the same leader was a blip and ends the wait; a stepping-down frame does not", async () => {
  for (
    const [after, waiting] of [["closed", false], ["frame", true]] as const
  ) {
    const feed = new FakeFeed();
    const { store, leadership } = setup({ feed });
    await withLeaderRecord(store, "old", 2);
    await leadership.start("follower");
    try {
      leadership.leaderGoing(after);
      feed.current_ = true;
      await leadership.tick();
      assertEquals(leadership.awaitingNewLeader, waiting);
    } finally {
      await leadership.stop();
    }
  }
});

Deno.test("ServeLeadership.leaderGoing: with no leader known, reading the old record does not end the wait", async () => {
  const { lease, store, leadership } = setup();
  await leadership.start("follower");
  try {
    leadership.leaderGoing("closed");
    await withLeaderRecord(store, "old", 2);
    lease.current = 2;
    await leadership.tick();
    assertEquals(leadership.leader()?.instanceId, "old");
    assertEquals(leadership.awaitingNewLeader, true);
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership.leaderGoing: while waiting, the lease is tried each second but the copy is restored once a tick", async () => {
  let now = Date.now();
  const feed = new FakeFeed();
  const { lease, store, events, leadership } = setup({ now: () => now, feed });
  await withLeaderRecord(store, "old", 2);
  await leadership.start("follower");
  try {
    leadership.leaderGoing("closed");
    await leadership.tick();
    await leadership.tick();
    assertEquals(lease.takes, 2);
    assertEquals(events.filter((e) => e === "refresh"), []);
    now += 3_600_000;
    leadership.leaderGoing("closed");
    await leadership.tick();
    assertEquals(events.filter((e) => e === "refresh"), ["refresh"]);
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership.leaderGoing: a wait begun with no leader known ends once a successor above the first named is recorded", async () => {
  const { lease, store, leadership } = setup({ feed: new FakeFeed() });
  await leadership.start("follower");
  try {
    leadership.leaderGoing("frame");
    await withLeaderRecord(store, "old", 2);
    lease.current = 2;
    await leadership.tick();
    assertEquals(leadership.awaitingNewLeader, true);
    await withLeaderRecord(store, "successor", 3);
    lease.current = 3;
    await leadership.tick();
    assertEquals(leadership.awaitingNewLeader, false);
  } finally {
    await leadership.stop();
  }
});

function stalledFeed(): FakeFeed {
  const feed = new FakeFeed();
  // a feed whose apply chain waits on a leader that stalled with its socket open
  feed.stop = () => {
    feed.stops++;
    return new Promise<void>(() => {});
  };
  return feed;
}

Deno.test("ServeLeadership: a follower whose feed stop never returns tries no lease while it runs, since an apply may still change its copy", async () => {
  const lease = new FakeLease();
  const feed = stalledFeed();
  const leadership = new ServeLeadership({
    instanceId: "me",
    lease,
    store: memoryStore(),
    feed,
    refreshCopy: () => Promise.resolve(),
    onLead: () => Promise.resolve(),
    onLostLead: () => Promise.resolve(),
    tickMs: 200,
  });
  await leadership.start("follower");
  try {
    await waitFor(() => feed.stops >= 1, "the feed to be stopped");
    const takes = lease.takes;
    lease.free = 4;
    await leadership.tick();
    await leadership.tick();
    assertEquals(lease.takes, takes);
    assertEquals(leadership.role, "follower");
  } finally {
    await leadership.stop().catch(() => {});
  }
});

Deno.test("ServeLeadership: a restore still running past the cap after the holder's lease lapsed is aborted, and the lease is tried", async () => {
  const lease = new FakeLease();
  const feed = new FakeFeed();
  const refresh = hangingRefresh();
  const leadership = new ServeLeadership({
    instanceId: "me",
    lease,
    store: memoryStore(),
    feed,
    refreshCopy: refresh.refreshCopy,
    onLead: () => Promise.resolve(),
    onLostLead: () => Promise.resolve(),
    tickMs: 3_600_000,
    refreshPastLapseMs: 200,
  });
  await leadership.start("follower");
  try {
    const expiry = Date.now() + 100;
    lease.expiry = expiry;
    lease.freeFrom = { at: expiry, fence: 3 };
    await leadership.tick();
    assertEquals(refresh.state.aborted, 1);
    await leadership.tick();
    assertEquals(leadership.role, "leader");
  } finally {
    refresh.end();
    await leadership.stop();
  }
});

Deno.test("ServeLeadership: the copy work a busy lease leaves is told to stop by the end of the tick", async () => {
  const lease = new FakeLease();
  const signals: (AbortSignal | undefined)[] = [];
  // a busy lease whose follow work only ends when told to
  lease.take = (follow?: AbortSignal) => {
    lease.takes++;
    signals.push(follow);
    return new Promise((resolve) =>
      follow?.addEventListener("abort", () => resolve("follower"), {
        once: true,
      })
    );
  };
  const leadership = new ServeLeadership({
    instanceId: "me",
    lease,
    store: memoryStore(),
    refreshCopy: () => Promise.resolve(),
    onLead: () => Promise.resolve(),
    onLostLead: () => Promise.resolve(),
    tickMs: 3_600_000,
  });
  await leadership.start("follower");
  try {
    lease.expiry = Date.now() + 50;
    await leadership.tick();
    const signal = signals.at(-1);
    assert(signal !== undefined, "take was given a signal");
    assert(signal.aborted, "the tick ended because the signal aborted");
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership: a check whose next delay cannot be timed still arms the next one", async () => {
  const lease = new FakeLease();
  const leadership = new ServeLeadership({
    instanceId: "me",
    lease,
    store: memoryStore(),
    refreshCopy: () => Promise.resolve(),
    onLead: () => Promise.resolve(),
    onLostLead: () => Promise.resolve(),
    tickMs: 100,
  });
  await leadership.start("follower");
  try {
    lease.expiresAt = () => {
      throw new Error("the lease records cannot be read");
    };
    const before = lease.takes;
    await waitFor(() => lease.takes >= before + 3, "later checks to run");
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership: a long restore while the holder keeps renewing is never cut", async () => {
  const lease = new FakeLease();
  const feed = new FakeFeed();
  const refresh = hangingRefresh();
  const leadership = new ServeLeadership({
    instanceId: "me",
    lease,
    store: memoryStore(),
    feed,
    refreshCopy: refresh.refreshCopy,
    onLead: () => Promise.resolve(),
    onLostLead: () => Promise.resolve(),
    tickMs: 3_600_000,
    refreshPastLapseMs: 100,
  });
  await leadership.start("follower");
  const renewing = setInterval(() => {
    lease.expiry = Date.now() + 100;
  }, 20);
  try {
    lease.expiry = Date.now() + 100;
    const ticking = leadership.tick();
    const until = Date.now() + 800;
    await waitFor(() => Date.now() >= until, "the restore to outlast the cap");
    clearInterval(renewing);
    refresh.end();
    await ticking;
    assertEquals([refresh.state.calls, refresh.state.aborted], [1, 0]);
  } finally {
    clearInterval(renewing);
    refresh.end();
    await leadership.stop();
  }
});

Deno.test("ServeLeadership: a restore still hanging after the holder released its lease is cut, and the lease is tried", async () => {
  const lease = new FakeLease();
  const refresh = hangingRefresh();
  const leadership = new ServeLeadership({
    instanceId: "me",
    lease,
    store: memoryStore(),
    feed: new FakeFeed(),
    refreshCopy: refresh.refreshCopy,
    onLead: () => Promise.resolve(),
    onLostLead: () => Promise.resolve(),
    tickMs: 3_600_000,
    refreshPastLapseMs: 200,
  });
  await leadership.start("follower");
  try {
    // released: expiresAt reads 0
    lease.expiry = 0;
    await leadership.tick();
    assertEquals(refresh.state.aborted, 1);
    lease.free = 5;
    await leadership.tick();
    assertEquals(leadership.role, "leader");
  } finally {
    refresh.end();
    await leadership.stop();
  }
});

Deno.test("ServeLeadership.stop: a restore that was cut and ignores its abort does not hold the stop", async () => {
  const lease = new FakeLease();
  let calls = 0;
  const leadership = new ServeLeadership({
    instanceId: "me",
    lease,
    store: memoryStore(),
    feed: new FakeFeed(),
    refreshCopy: () => {
      calls++;
      return new Promise<void>(() => {});
    },
    onLead: () => Promise.resolve(),
    onLostLead: () => Promise.resolve(),
    tickMs: 3_600_000,
    refreshPastLapseMs: 100,
  });
  await leadership.start("follower");
  lease.expiry = Date.now() + 50;
  await leadership.tick();
  assertEquals(calls, 1);
  await leadership.stop();
});

Deno.test("ServeLeadership: no lease is tried while a cut restore has not settled; once it has, the lease is taken and led", async () => {
  const lease = new FakeLease();
  const settle = Promise.withResolvers<void>();
  const leadership = new ServeLeadership({
    instanceId: "me",
    lease,
    store: memoryStore(),
    feed: new FakeFeed(),
    // past its install, so the abort does not stop it
    refreshCopy: () => settle.promise,
    onLead: () => Promise.resolve(),
    onLostLead: () => Promise.resolve(),
    tickMs: 300,
    refreshPastLapseMs: 100,
  });
  await leadership.start("follower");
  try {
    lease.expiry = Date.now() + 50;
    await leadership.tick();
    const takes = lease.takes;
    lease.free = 6;
    await leadership.tick();
    assertEquals(lease.takes, takes);
    assertEquals(lease.holdsCurrent(), false);
    settle.resolve();
    await leadership.tick();
    assertEquals(leadership.role, "leader");
  } finally {
    settle.resolve();
    await leadership.stop();
  }
});

Deno.test("ServeLeadership: a node that wins the lease but cannot stop the old leader's feed gives the lead up as a lost lead does", async () => {
  const lease = new FakeLease();
  const feed = new FakeFeed();
  feed.current_ = true;
  feed.stop = () => {
    feed.stops++;
    return new Promise<void>(() => {});
  };
  const events: string[] = [];
  const leadership = new ServeLeadership({
    instanceId: "me",
    lease,
    store: memoryStore(),
    feed,
    refreshCopy: () => Promise.resolve(),
    onLead: () => {
      events.push("lead");
      return Promise.resolve();
    },
    onLostLead: () => {
      events.push("lost");
      return Promise.resolve();
    },
    tickMs: 3_600_000,
  });
  await leadership.start("follower");
  try {
    lease.free = 7;
    await leadership.tick();
    await leadership.lostLeadHandled();
    assertEquals(events, ["lost"]);
    assertEquals(leadership.role, "follower");
  } finally {
    await leadership.stop().catch(() => {});
  }
});

Deno.test("ServeLeadership: a takeover is one root span from the lease won, timed from the lapse, with its feed stop, record and lead steps beneath it; a follower tick that loses opens none", async () => {
  await withCapturedSpans(async (spans) => {
    const lease = new FakeLease();
    const feed = new FakeFeed();
    feed.current_ = true;
    const leadership = new ServeLeadership({
      instanceId: "me",
      lease,
      store: memoryStore(),
      feed,
      refreshCopy: () => Promise.resolve(),
      onLead: async () => {
        await withLeadStepSpan("settling", () => Promise.resolve());
      },
      onLostLead: () => Promise.resolve(),
      tickMs: 3_600_000,
    });
    await leadership.start("follower");
    try {
      await leadership.tick();
      assertEquals(lease.takes, 1);
      assertEquals(
        spans.filter((span) => span.name.startsWith("swamp.serve.")),
        [],
      );
      lease.expiry = Date.now() - 5_000;
      lease.free = 4;
      await leadership.tick();
      assertEquals(leadership.role, "leader");
      const takeover = findSpan(spans, "swamp.serve.takeover");
      assertEquals(takeover.parentSpanId, undefined);
      assert(
        (takeover
          .attributes["swamp.serve.takeover.since_lapse_ms"] as number) >=
          5_000,
      );
      for (
        const name of [
          "swamp.serve.takeover.feed_stop",
          "swamp.serve.takeover.record",
          "swamp.serve.takeover.lead",
        ]
      ) {
        assert(isChildOf(findSpan(spans, name), takeover), name);
      }
      const step = findSpan(spans, "swamp.serve.lead.step");
      assertEquals(step.attributes["swamp.serve.lead.step.name"], "settling");
      assert(isChildOf(step, findSpan(spans, "swamp.serve.takeover.lead")));
    } finally {
      await leadership.stop();
    }
  });
});

/**
 * each follow goes silent after the next of silenceAfterMs, as a feed whose
 * leader stopped sending; past the list a followed feed stays current
 */
class SilentFeed extends FakeFeed {
  silenceAfterMs: number[] = [];
  silentAtMs: number | undefined;
  override current = () =>
    this.silentAtMs === undefined || Date.now() <= this.silentAtMs;
  override follow = (leader: { instanceId: string } | undefined) => {
    this.followed.push(leader?.instanceId);
    const after = this.silenceAfterMs.shift();
    this.silentAtMs = after === undefined ? undefined : Date.now() + after;
  };
  silentAt = () => this.silentAtMs;
}

async function storeNamingOther(fence: number) {
  const store = memoryStore();
  await store.put(
    SERVE_LEADER_KEY,
    serializeServeLeader({
      instanceId: "other",
      fence,
      since: new Date().toISOString(),
    }),
  );
  return store;
}

Deno.test("ServeLeadership: a silent feed starts the restore before the holder's lease lapses, and the lease is taken as soon as the restore ends past the lapse (swamp-club#5196)", async () => {
  const lease = new FakeLease();
  const feed = new SilentFeed();
  const refresh = hangingRefresh();
  const atRestore: { takes: number; held: boolean }[] = [];
  const leadership = new ServeLeadership({
    instanceId: "me",
    lease,
    store: await storeNamingOther(2),
    feed,
    refreshCopy: (signal) => {
      atRestore.push({ takes: lease.takes, held: lease.holdsCurrent() });
      return refresh.refreshCopy(signal);
    },
    onLead: () => Promise.resolve(),
    onLostLead: () => Promise.resolve(),
    tickMs: 3_600_000,
  });
  const expiry = Date.now() + 3_000;
  lease.expiry = expiry;
  lease.freeFrom = { at: expiry, fence: 3 };
  feed.silenceAfterMs = [100];
  await leadership.start("follower");
  try {
    await waitFor(
      () => refresh.state.calls === 1,
      "the silence to start a restore",
      { timeoutMs: 10_000 },
    );
    // its take lost, as the lease had not lapsed, and the restore takes none
    assertEquals(atRestore, [{ takes: 1, held: false }]);
    assertEquals(leadership.role, "follower");
    await waitFor(
      () => Date.now() > expiry + 1_500,
      "the lease to lapse past its margin",
      { timeoutMs: 10_000 },
    );
    assertEquals(lease.takes, 1, "no take while the restore runs");
    refresh.end();
    // joins the tick the silence started
    await leadership.tick();
    assertEquals(leadership.role, "leader");
    assertEquals(lease.takes, 2);
    assertEquals(lease.fence(), 3);
  } finally {
    refresh.end();
    await leadership.stop();
  }
});

Deno.test("ServeLeadership: a restore that ends past the holder's lapse takes at once against the real lease, which reads a lapsed lease as its lapse time (swamp-club#5196)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-leadership-lapse-" });
  try {
    // the real lease read: renewal + TTL + skew, held or lapsed
    const ttlMs = 1_000;
    const lapse = Date.now() + 2_000;
    const planted = await plantV3WriterLease(dir, {
      pid: Deno.pid,
      ttlMs,
      acquiredAt: new Date(lapse - ttlMs - WRITER_LEASE_CLOCK_SKEW_MS),
    });
    const lease = new FakeLease();
    lease.expiresAt = () => v3WriterLeaseExpiresAt(dir);
    lease.freeFrom = { at: lapse, fence: planted.fence + 1 };
    const feed = new SilentFeed();
    const refresh = hangingRefresh();
    const leadership = new ServeLeadership({
      instanceId: "me",
      lease,
      store: await storeNamingOther(planted.fence),
      feed,
      refreshCopy: (signal) => refresh.refreshCopy(signal),
      onLead: () => Promise.resolve(),
      onLostLead: () => Promise.resolve(),
      tickMs: 3_600_000,
    });
    feed.silenceAfterMs = [100];
    await leadership.start("follower");
    try {
      await waitFor(
        () => refresh.state.calls === 1,
        "the silence to start a restore",
        { timeoutMs: 10_000 },
      );
      assertEquals(lease.takes, 1);
      await waitFor(
        () => Date.now() > lapse + 1_500,
        "the planted lease to lapse past its margin",
        { timeoutMs: 10_000 },
      );
      assertEquals(await v3WriterLeaseExpiresAt(dir), lapse);
      refresh.end();
      // joins the tick the silence started
      await leadership.tick();
      assertEquals(leadership.role, "leader");
      assertEquals(lease.takes, 2);
    } finally {
      refresh.end();
      await leadership.stop();
    }
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("ServeLeadership: a restore cut past the real lease's lapse takes the lease soon after its left work settles, not a tick later (swamp-club#5196)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-leadership-cut-" });
  try {
    const ttlMs = 1_000;
    const lapse = Date.now() + 2_000;
    const planted = await plantV3WriterLease(dir, {
      pid: Deno.pid,
      ttlMs,
      acquiredAt: new Date(lapse - ttlMs - WRITER_LEASE_CLOCK_SKEW_MS),
    });
    const lease = new FakeLease();
    lease.expiresAt = () => v3WriterLeaseExpiresAt(dir);
    lease.freeFrom = { at: lapse, fence: planted.fence + 1 };
    const feed = new SilentFeed();
    // a restore that ignores its abort, so the cut leaves it running
    const aborted = Promise.withResolvers<void>();
    const settle = Promise.withResolvers<void>();
    let calls = 0;
    const leadership = new ServeLeadership({
      instanceId: "me",
      lease,
      store: await storeNamingOther(planted.fence),
      feed,
      refreshCopy: async (signal) => {
        calls++;
        signal?.addEventListener("abort", () => aborted.resolve(), {
          once: true,
        });
        await settle.promise;
        signal?.throwIfAborted();
      },
      onLead: () => Promise.resolve(),
      onLostLead: () => Promise.resolve(),
      tickMs: 3_600_000,
      refreshPastLapseMs: 200,
    });
    feed.silenceAfterMs = [100];
    await leadership.start("follower");
    try {
      await waitFor(
        () => calls === 1,
        "the silence to start a restore",
        { timeoutMs: 10_000 },
      );
      const takesBeforeCut = lease.takes;
      await aborted.promise;
      assert(Date.now() >= lapse, "cut only past the lapse");
      // past the margin a scheduled retry waits on the left work
      await waitFor(
        () => Date.now() > lapse + 2_000,
        "a while past the cut",
        { timeoutMs: 10_000 },
      );
      assertEquals(lease.takes, takesBeforeCut, "no take while work is left");
      const settledAt = Date.now();
      settle.resolve();
      await waitFor(
        () => leadership.role === "leader",
        "the lease to be taken once the left work settles",
        { timeoutMs: 5_000 },
      );
      const after = Date.now() - settledAt;
      assert(after < 2_000, `taken ${after} ms after the left work settled`);
      assertEquals(lease.takes, takesBeforeCut + 1);
    } finally {
      settle.resolve();
      await leadership.stop();
    }
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("ServeLeadership: a false silence, while the leader keeps renewing, restores but never takes the lease, and the leader keeps leading at its fence (swamp-club#5196)", async () => {
  const lease = new FakeLease();
  lease.current = 2;
  const feed = new SilentFeed();
  const store = await storeNamingOther(2);
  const events: string[] = [];
  const leadership = new ServeLeadership({
    instanceId: "me",
    lease,
    store,
    feed,
    refreshCopy: () => {
      events.push("refresh");
      return Promise.resolve();
    },
    onLead: () => {
      events.push("lead");
      return Promise.resolve();
    },
    onLostLead: () => Promise.resolve(),
    abortForwards: () => {
      events.push("abort-forwards");
    },
    tickMs: 3_600_000,
  });
  const renewing = setInterval(() => {
    lease.expiry = Date.now() + 2_000;
  }, 20);
  lease.expiry = Date.now() + 2_000;
  feed.silenceAfterMs = [50];
  await leadership.start("follower");
  try {
    await waitFor(
      () => events.includes("refresh") && feed.followed.length >= 2,
      "the silence to restore the copy and follow the feed again",
      { timeoutMs: 10_000 },
    );
    await leadership.tick();
    assertEquals(events.filter((event) => event !== "refresh"), []);
    assert(lease.takes >= 1);
    assertEquals(lease.hold, undefined, "the lease was never taken");
    assertEquals(leadership.role, "follower");
    assertEquals(leadership.leader()?.instanceId, "other");
    assertEquals(leadership.leader()?.fence, 2);
    assertEquals(await lease.currentFence(), 2);
    assertEquals(recorded(store)?.instanceId, "other");
    assertEquals(recorded(store)?.fence, 2);
    assertEquals(feed.followed, ["other", "other"]);
  } finally {
    clearInterval(renewing);
    await leadership.stop();
  }
});

/** the real lease's lapse after a renewal: its TTL plus the clock skew allowed */
const LEASE_HORIZON_MS = 25_000;

/**
 * a feed on the leadership's clock: silent past its bound after its follow or
 * last frame, only on the leader and fence it follows; a stop follows nothing
 */
class ClockFeed implements FollowerCopyFeed {
  leader: ServeLeader | undefined;
  since: number | undefined;
  silences: number[] = [];
  bound = FOLLOWER_FEED_SILENCE_MS;
  follows: (number | undefined)[] = [];
  stops = 0;
  stopGate: Promise<void> | undefined;
  onFollow: ((count: number) => void) | undefined;
  constructor(readonly clock: () => number) {}
  #on(leader: ServeLeader | undefined): boolean {
    return this.leader !== undefined && leader !== undefined &&
      leader.instanceId === this.leader.instanceId &&
      leader.fence === this.leader.fence;
  }
  #quiet(): boolean {
    const at = this.silentAt();
    return at !== undefined && this.clock() > at;
  }
  silentAt = (): number | undefined =>
    this.leader === undefined || this.since === undefined
      ? undefined
      : this.since + this.bound;
  current = (leader: ServeLeader | undefined): boolean =>
    this.#on(leader) && !this.#quiet();
  silent = (leader: ServeLeader | undefined): boolean =>
    this.#on(leader) && this.#quiet();
  staleReason = (leader: ServeLeader | undefined) =>
    this.current(leader) ? undefined : "stale in the test";
  follow = (leader: ServeLeader | undefined) => {
    this.follows.push(leader?.fence);
    this.leader = leader;
    this.since = this.clock();
    this.bound = this.silences.shift() ?? FOLLOWER_FEED_SILENCE_MS;
    this.onFollow?.(this.follows.length);
  };
  frame(): void {
    this.since = this.clock();
  }
  stop = (): Promise<void> => {
    this.stops++;
    this.leader = undefined;
    return this.stopGate ?? Promise.resolve();
  };
}

function nameLeader(
  store: ControlPlaneStore,
  fence: number,
  instanceId = "other",
  address?: string,
): Promise<void> {
  return store.put(
    SERVE_LEADER_KEY,
    serializeServeLeader({
      instanceId,
      fence,
      since: new Date().toISOString(),
      ...(address !== undefined ? { address } : {}),
    }),
  );
}

/**
 * a follower on a clock the test moves; it starts with no leader named, so no
 * tick is timed off a silence until the test names one
 */
async function silenceSetup(
  options: {
    tickMs?: number;
    feed?: (clock: () => number) => FollowerCopyFeed;
    refreshCopy?: () => Promise<void>;
  } = {},
) {
  let t = Date.now();
  const now = () => t;
  const lease = new FakeLease();
  lease.current = 2;
  const clockFeed = new ClockFeed(now);
  const feed = options.feed?.(now) ?? clockFeed;
  const backing = memoryStore();
  let failReads = false;
  const store: ControlPlaneStore = {
    ...backing,
    get: (key) =>
      failReads
        ? Promise.reject(new Error("the record is unreadable"))
        : backing.get(key),
  };
  let refreshes = 0;
  const events: string[] = [];
  const leadership = new ServeLeadership({
    instanceId: "me",
    lease,
    store,
    feed,
    refreshCopy: async () => {
      refreshes++;
      events.push("refresh");
      await options.refreshCopy?.();
    },
    onLead: () => {
      events.push("lead");
      return Promise.resolve();
    },
    onLostLead: () => Promise.resolve(),
    tickMs: options.tickMs ?? 3_600_000,
    now,
  });
  await leadership.start("follower");
  return {
    lease,
    feed: clockFeed,
    store,
    leadership,
    now,
    advance: (ms: number) => {
      t += ms;
    },
    renew: (horizon = LEASE_HORIZON_MS) => {
      lease.expiry = t + horizon;
    },
    failReads: (fail: boolean) => {
      failReads = fail;
    },
    restores: () => refreshes,
    /** feed stops no restore followed */
    holds: () => clockFeed.stops - refreshes,
  };
}

type SilenceSetup = Awaited<ReturnType<typeof silenceSetup>>;

async function restoredOnFirstSilence(
  s: SilenceSetup,
  horizon = LEASE_HORIZON_MS,
): Promise<void> {
  await nameLeader(s.store, 2);
  s.renew(horizon);
  await s.leadership.tick();
  assertEquals(s.restores(), 1, "the leader named is followed after a restore");
  s.advance(FOLLOWER_FEED_SILENCE_MS + 1);
  s.renew(horizon);
  await s.leadership.tick();
  assertEquals(s.restores(), 2, "the first silence restores");
}

async function silenceSeen(
  s: SilenceSetup,
  horizon = LEASE_HORIZON_MS,
): Promise<void> {
  // a frame after the follow, so it moves when the feed falls silent
  s.advance(1);
  s.feed.frame();
  s.advance(FOLLOWER_FEED_SILENCE_MS + 1);
  s.renew(horizon);
  await s.leadership.tick();
}

const SILENCE_CYCLE_MS = FOLLOWER_FEED_SILENCE_MS + 2 +
  SILENCE_RENEWAL_RECHECK_MS;

async function renewalRechecked(
  s: SilenceSetup,
  renewed: boolean,
  horizon = LEASE_HORIZON_MS,
): Promise<void> {
  s.advance(SILENCE_RENEWAL_RECHECK_MS);
  if (renewed) s.renew(horizon);
  await s.leadership.tick();
}

Deno.test("ServeLeadership: the renewal re-check comes one renewal of serve's writer lease plus a second after the silence, and the window is five minutes (swamp-club#5200)", () => {
  assertEquals(SILENCE_RENEWAL_RECHECK_MS, 6_000);
  assertEquals(SILENCE_RESTORE_WINDOW_MS, 300_000);
});

Deno.test("ServeLeadership: the first silence of a followed leader restores at once (swamp-club#5200)", async () => {
  const s = await silenceSetup();
  try {
    await restoredOnFirstSilence(s);
    assertEquals(s.holds(), 0);
    assertEquals(s.feed.follows, [undefined, 2, 2]);
  } finally {
    await s.leadership.stop();
  }
});

Deno.test("ServeLeadership: repeated false silences while the holder renews restore once in the window; each is held after a renewal and the feed followed again (swamp-club#5200)", async () => {
  const s = await silenceSetup();
  try {
    await restoredOnFirstSilence(s);
    const restoredAt = s.now();
    let held = 0;
    while (
      s.now() + SILENCE_CYCLE_MS - restoredAt < SILENCE_RESTORE_WINDOW_MS
    ) {
      const follows = s.feed.follows.length;
      await silenceSeen(s);
      assertEquals(s.restores(), 2, "nothing restores before the re-check");
      assertEquals(s.feed.follows.length, follows, "nor is it followed again");
      await renewalRechecked(s, true);
      held++;
      assertEquals(s.restores(), 2);
      assertEquals(s.holds(), held);
      assertEquals(s.feed.follows.length, follows + 1);
    }
    assert(held >= 10, `${held} silences held`);
  } finally {
    await s.leadership.stop();
  }
});

Deno.test("ServeLeadership: false silences that go on past the window restore once more after it, and not again inside the next (swamp-club#5200)", async () => {
  const s = await silenceSetup();
  try {
    await restoredOnFirstSilence(s);
    const firstAt = s.now();
    const restoredAfter: number[] = [];
    // the last cycle ends inside the window the second restore opens
    while (
      s.now() + SILENCE_CYCLE_MS - firstAt < 2 * SILENCE_RESTORE_WINDOW_MS
    ) {
      const before = s.restores();
      await silenceSeen(s);
      if (s.restores() === before) await renewalRechecked(s, true);
      if (s.restores() > before) restoredAfter.push(s.now() - firstAt);
    }
    assertEquals(restoredAfter.length, 1, "one restore past the first window");
    assert(restoredAfter[0] >= SILENCE_RESTORE_WINDOW_MS);
    assertEquals(s.restores(), 3);
  } finally {
    await s.leadership.stop();
  }
});

Deno.test("ServeLeadership: a holder that does not renew after a silence inside the window is restored at the re-check (swamp-club#5200)", async () => {
  const s = await silenceSetup();
  try {
    await restoredOnFirstSilence(s);
    await silenceSeen(s);
    assertEquals(s.restores(), 2, "the silence waits for the re-check");
    await renewalRechecked(s, false);
    assertEquals(s.restores(), 3);
    assertEquals(s.holds(), 0);
  } finally {
    await s.leadership.stop();
  }
});

Deno.test("ServeLeadership: a silence after the holder's lease lapsed restores at once inside the window, and the lease is taken (swamp-club#5200)", async () => {
  const s = await silenceSetup();
  try {
    await restoredOnFirstSilence(s);
    s.feed.frame();
    s.advance(LEASE_HORIZON_MS + 200);
    await s.leadership.tick();
    assertEquals(s.restores(), 3, "no re-check after a lapse");
    assertEquals(s.holds(), 0);
    s.lease.free = 3;
    s.advance(1_000);
    await s.leadership.tick();
    assertEquals(s.leadership.role, "leader");
  } finally {
    await s.leadership.stop();
  }
});

Deno.test("ServeLeadership: a silence after the holder released its lease is never held (swamp-club#5200)", async () => {
  const s = await silenceSetup();
  try {
    await restoredOnFirstSilence(s);
    s.feed.frame();
    s.advance(FOLLOWER_FEED_SILENCE_MS + 1);
    s.lease.expiry = 0;
    await s.leadership.tick();
    assertEquals(s.restores(), 3);
    assertEquals(s.holds(), 0);
  } finally {
    await s.leadership.stop();
  }
});

Deno.test("ServeLeadership: a silence while a new leader is awaited is never held (swamp-club#5200)", async () => {
  const tickMs = 2 * FOLLOWER_FEED_SILENCE_MS;
  const s = await silenceSetup({ tickMs });
  try {
    await restoredOnFirstSilence(s);
    s.leadership.leaderGoing("frame");
    s.feed.frame();
    s.advance(tickMs + 1);
    s.renew();
    await s.leadership.tick();
    // the awaited lease is also tried on its own each second
    await waitFor(() => s.restores() === 3, "the silence to restore");
    assertEquals(s.holds(), 0);
  } finally {
    await s.leadership.stop();
  }
});

Deno.test("ServeLeadership: a silence whose holder's lapse cannot be read, as the read throws or does not answer, is never held (swamp-club#5200)", async () => {
  for (const unreadable of ["throws", "hangs"] as const) {
    // the tick gives up on a read that does not answer at its end
    const s = await silenceSetup({ tickMs: 300 });
    const hung: (() => void)[] = [];
    try {
      await restoredOnFirstSilence(s);
      s.lease.expiresAt = () =>
        unreadable === "throws"
          ? Promise.reject(new Error("the lease is unreadable"))
          : new Promise<number | undefined>((resolve) => {
            hung.push(() => resolve(undefined));
          });
      s.feed.frame();
      s.advance(FOLLOWER_FEED_SILENCE_MS + 1);
      await s.leadership.tick();
      await waitFor(
        () => s.restores() === 3,
        `a lapse read that ${unreadable}`,
      );
      assertEquals(s.holds(), 0);
    } finally {
      s.lease.expiresAt = () => Promise.resolve(undefined);
      for (const resolve of hung) resolve();
      await s.leadership.stop();
    }
  }
});

Deno.test("ServeLeadership: a silence inside the window restores when the leader record could not be read this tick, or the lease is at a higher fence (swamp-club#5200)", async () => {
  for (const unreadRecord of [true, false]) {
    const s = await silenceSetup();
    try {
      await restoredOnFirstSilence(s);
      s.lease.current = 3;
      s.failReads(unreadRecord);
      await silenceSeen(s);
      assertEquals(s.restores(), 3);
      assertEquals(s.holds(), 0);
    } finally {
      await s.leadership.stop();
    }
  }
});

Deno.test("ServeLeadership: a held silence whose feed stop does not finish follows nothing again, and the next tick restores (swamp-club#5200)", async () => {
  // a near lapse keeps the wait for the stop short
  const horizon = 500;
  const s = await silenceSetup();
  const gate = Promise.withResolvers<void>();
  try {
    await restoredOnFirstSilence(s, horizon);
    await silenceSeen(s, horizon);
    const follows = s.feed.follows.length;
    s.feed.stopGate = gate.promise;
    await renewalRechecked(s, true, horizon);
    assertEquals(s.feed.follows.length, follows, "nothing followed again");
    assertEquals(s.restores(), 2);
    assertEquals(s.holds(), 1);
    s.feed.stopGate = undefined;
    gate.resolve();
    s.advance(100);
    s.renew(horizon);
    await s.leadership.tick();
    assertEquals(s.restores(), 3);
    assertEquals(s.feed.follows.length, follows + 1);
  } finally {
    gate.resolve();
    await s.leadership.stop();
  }
});

Deno.test("ServeLeadership: a restore the leader changed under holds nothing, so the new leader's first silence restores (swamp-club#5200)", async () => {
  const change = {
    armed: false,
    store: undefined as ControlPlaneStore | undefined,
  };
  const s = await silenceSetup({
    refreshCopy: async () => {
      if (!change.armed || change.store === undefined) return;
      change.armed = false;
      await nameLeader(change.store, 3, "successor");
      s.lease.current = 3;
    },
  });
  change.store = s.store;
  try {
    await nameLeader(s.store, 2);
    s.renew();
    await s.leadership.tick();
    s.advance(FOLLOWER_FEED_SILENCE_MS + 1);
    s.renew();
    change.armed = true;
    await s.leadership.tick();
    assertEquals(s.restores(), 2);
    assertEquals(s.feed.follows.at(-1), 3);
    await silenceSeen(s);
    assertEquals(s.restores(), 3);
    assertEquals(s.holds(), 0);
  } finally {
    await s.leadership.stop();
  }
});

Deno.test("ServeLeadership: a re-followed feed silent again with no frame since restores, so a first page slower than the silence bound is not followed again for ever (swamp-club#5200)", async () => {
  const sockets: { open(): void }[] = [];
  const s = await silenceSetup({
    feed: (clock) =>
      new FollowerFeed({
        link: {
          openSocket: () => {
            const socket = {
              readyState: WebSocket.CONNECTING as number,
              onopen: null as (() => void) | null,
              onclose: null as ((event: CloseEvent) => void) | null,
              onmessage: null,
              onerror: null,
              send: () => {},
              open() {
                this.readyState = WebSocket.OPEN;
                this.onopen?.();
              },
              close() {
                this.readyState = WebSocket.CLOSED;
                this.onclose?.(new CloseEvent("close", { code: 1000 }));
              },
            };
            sockets.push(socket);
            return { socket };
          },
        } as unknown as LeaderLink,
        peerToken: () => Promise.resolve("swamp-peer.k"),
        copyCursor: () => 0,
        apply: () => Promise.resolve(),
        onFresh: () => {},
        now: clock,
      }),
  });
  const opened = async (count: number) => {
    await waitFor(() => sockets.length === count, `socket ${count}`);
    sockets[count - 1].open();
  };
  try {
    await nameLeader(s.store, 2, "other", "http://10.0.0.2:9090");
    s.renew();
    await s.leadership.tick();
    assertEquals(s.restores(), 1);
    await opened(1);
    s.advance(FOLLOWER_FEED_SILENCE_MS + 1);
    s.renew();
    await s.leadership.tick();
    assertEquals(s.restores(), 2, "the first silence restores");
    await opened(2);
    // no first page within the bound, then or after
    s.advance(FOLLOWER_FEED_SILENCE_MS + 1);
    s.renew();
    await s.leadership.tick();
    assertEquals(s.restores(), 2, "waits for the renewal re-check");
    s.advance(SILENCE_RENEWAL_RECHECK_MS);
    s.renew();
    await s.leadership.tick();
    assertEquals(s.restores(), 2, "held: the feed is followed again");
    await opened(3);
    s.advance(FOLLOWER_FEED_SILENCE_MS + 1);
    s.renew();
    await s.leadership.tick();
    assertEquals(s.restores(), 3, "silent again with no frame: restored");
  } finally {
    await s.leadership.stop();
  }
});

/** a follower on the real clock, its feed silent after each of feed.silences */
async function realClockSetup() {
  const lease = new FakeLease();
  lease.current = 2;
  const feed = new ClockFeed(Date.now);
  const events: string[] = [];
  const leadership = new ServeLeadership({
    instanceId: "me",
    lease,
    store: await storeNamingOther(2),
    feed,
    refreshCopy: () => {
      events.push("refresh");
      return Promise.resolve();
    },
    onLead: () => {
      events.push("lead");
      return Promise.resolve();
    },
    onLostLead: () => Promise.resolve(),
    tickMs: 3_600_000,
    renewalRecheckMs: 200,
  });
  return {
    lease,
    feed,
    events,
    leadership,
    restores: () => events.filter((event) => event === "refresh").length,
  };
}

Deno.test("ServeLeadership: a leader that dies just after a renewal inside the window is restored at the re-check, before its lease is taken a margin past its lapse (swamp-club#5200)", async () => {
  const r = await realClockSetup();
  r.feed.silences = [50, 50];
  let followedTwice = false;
  r.feed.onFollow = (count) => {
    if (count === 2) followedTwice = true;
  };
  // the holder renews until the follower's first lapse read after its second
  // follow (#holderLapse, the lapse the re-check compares against), then dies:
  // what the follower reads never depends on when a timer fires
  let diedAt: number | undefined;
  r.lease.expiresAt = () => {
    if (diedAt === undefined && followedTwice) {
      const renewedAt = Date.now();
      diedAt = renewedAt + 1;
      r.lease.freeFrom = { at: diedAt + 1_500, fence: 3 };
      return Promise.resolve(renewedAt + 1_500);
    }
    return Promise.resolve((diedAt ?? Date.now()) + 1_500);
  };
  await r.leadership.start("follower");
  try {
    await waitFor(() => r.leadership.role === "leader", "the lease taken", {
      timeoutMs: 10_000,
    });
    assertEquals(r.events, ["refresh", "refresh", "lead"]);
    assertEquals(r.feed.stops - r.restores(), 1, "only the takeover's stop");
  } finally {
    await r.leadership.stop();
  }
});

Deno.test("ServeLeadership: after a held silence the lease is still tried a margin past the holder's lapse, not at the next silence (swamp-club#5200)", async () => {
  const r = await realClockSetup();
  r.feed.silences = [50, 50, 3_600_000];
  const held = { takes: undefined as number | undefined };
  const renewing = setInterval(() => {
    r.lease.expiry = Date.now() + 60_000;
  }, 5);
  r.lease.expiry = Date.now() + 60_000;
  r.feed.onFollow = (count) => {
    if (count !== 3) return;
    clearInterval(renewing);
    r.lease.expiry = Date.now() + 300;
    held.takes = r.lease.takes;
  };
  await r.leadership.start("follower");
  try {
    await waitFor(() => held.takes !== undefined, "a silence held", {
      timeoutMs: 10_000,
    });
    await waitFor(
      () => r.lease.takes > (held.takes ?? Infinity),
      "the lease tried past the lapse",
      { timeoutMs: 5_000 },
    );
    assertEquals(r.restores(), 1);
    assertEquals(r.feed.stops - r.restores(), 1, "one hold");
  } finally {
    clearInterval(renewing);
    await r.leadership.stop();
  }
});

Deno.test("ServeLeadership: a feed that recovers before the renewal re-check drops the check, so the follower does not tick without delay past it (swamp-club#5200)", async () => {
  const r = await realClockSetup();
  r.feed.silences = [50, 50];
  const renewing = setInterval(() => {
    r.lease.expiry = Date.now() + 60_000;
  }, 5);
  r.lease.expiry = Date.now() + 60_000;
  const fenceRead = r.lease.currentFence;
  let checked = false;
  r.lease.currentFence = () => {
    checked = true;
    return fenceRead();
  };
  await r.leadership.start("follower");
  try {
    await waitFor(() => checked, "a silence waiting for its re-check", {
      timeoutMs: 10_000,
    });
    const take = r.lease.take;
    const takenAt: number[] = [];
    r.lease.take = () => {
      takenAt.push(Date.now());
      return take();
    };
    r.feed.frame();
    r.feed.bound = 3_600_000;
    // the holder stops renewing: the next tick due is the lease past its lapse
    clearInterval(renewing);
    const lapse = Date.now() + 600;
    r.lease.expiry = lapse;
    await waitFor(
      () => takenAt.some((at) => at >= lapse),
      "the lease tried past the lapse",
      { timeoutMs: 5_000 },
    );
    const beforeLapse = takenAt.filter((at) => at < lapse).length;
    assert(
      beforeLapse >= 1 && beforeLapse <= 2,
      `${beforeLapse} lease takes between the frame and the lapse`,
    );
    assertEquals(r.restores(), 1, "only the first silence restores");
  } finally {
    clearInterval(renewing);
    await r.leadership.stop();
  }
});

Deno.test("ServeLeadership: an overdue renewal re-check whose lease take fails is retried at the tick's pace, not without delay (swamp-club#5200)", async () => {
  const r = await realClockSetup();
  r.feed.silences = [50, 50];
  const renewing = setInterval(() => {
    r.lease.expiry = Date.now() + 60_000;
  }, 5);
  r.lease.expiry = Date.now() + 60_000;
  const fenceRead = r.lease.currentFence;
  let checked = false;
  r.lease.currentFence = () => {
    checked = true;
    return fenceRead();
  };
  await r.leadership.start("follower");
  try {
    await waitFor(() => checked, "a silence waiting for its re-check", {
      timeoutMs: 10_000,
    });
    const takenAt: number[] = [];
    r.lease.take = () => {
      takenAt.push(Date.now());
      return Promise.reject(new Error("the datastore is unreachable"));
    };
    // the holder stops renewing: the next tick due is the lease past its lapse
    clearInterval(renewing);
    const lapse = Date.now() + 600;
    r.lease.expiry = lapse;
    await waitFor(
      () => takenAt.some((at) => at >= lapse),
      "the lease tried past the lapse",
      { timeoutMs: 5_000 },
    );
    const beforeLapse = takenAt.filter((at) => at < lapse).length;
    assert(
      beforeLapse >= 1 && beforeLapse <= 2,
      `${beforeLapse} failed lease takes before the lapse`,
    );
  } finally {
    clearInterval(renewing);
    await r.leadership.stop();
  }
});

/** how far past the holder's lapse a follower first tries the lease */
const TAKE_MARGIN_MS = 1_000;

class QuietFeed extends FakeFeed {
  silence: string | undefined;
  silenceReason = () => this.silence;
}

Deno.test("ServeLeadership.unreadyStatus: a leader whose lease the store has not confirmed, as a thawed ex-leader, answers lead_unconfirmed until a renewal confirms it (swamp-club#5231)", async () => {
  const feed = new QuietFeed();
  const { lease, leadership } = setup({ feed });
  lease.hold = { fence: 4, lost: false };
  let confirmed = true;
  (lease as LeadershipLease & { confirmed?: () => boolean }).confirmed = () =>
    confirmed;
  await leadership.start("writer");
  try {
    assertEquals(leadership.unreadyStatus(), undefined);
    confirmed = false;
    assertEquals(leadership.unreadyStatus(), { status: "lead_unconfirmed" });
    // a leader's own stopped feed is never its silence
    feed.silence = "no frame in the test";
    assertEquals(leadership.unreadyStatus(), { status: "lead_unconfirmed" });
    confirmed = true;
    assertEquals(leadership.unreadyStatus(), undefined);
  } finally {
    await leadership.stop();
  }
});

async function quietFollower() {
  let t = 1_000_000;
  const feed = new QuietFeed();
  const lease = new FakeLease();
  const store = memoryStore();
  let refresh: (signal: AbortSignal) => Promise<void> = () => Promise.resolve();
  const leadership = new ServeLeadership({
    instanceId: "me",
    address: "http://10.0.0.1:9090",
    lease,
    store,
    feed,
    refreshCopy: (signal) => refresh(signal),
    onLead: () => Promise.resolve(),
    onLostLead: () => Promise.resolve(),
    tickMs: 3_600_000,
    now: () => t,
  });
  await nameLeader(store, 2, "other", "http://10.0.0.2:9090");
  lease.expiry = t + LEASE_HORIZON_MS;
  await leadership.start("follower");
  return {
    lease,
    leadership,
    feed,
    lapse: lease.expiry,
    at: (ms: number) => {
      t = ms;
    },
    restoreWith: (work: (signal: AbortSignal) => Promise<void>) => {
      refresh = work;
    },
  };
}

Deno.test("ServeLeadership.unreadyStatus: a follower whose feed is silent answers feed_silent only once the holder's lease, as its tick read it, is past the lapse and margin; a healthy follower answers nothing (swamp-club#5231)", async () => {
  const s = await quietFollower();
  try {
    assertEquals(s.leadership.unreadyStatus(), undefined, "healthy");
    s.feed.silence = "no frame in the test";
    assertEquals(s.leadership.unreadyStatus(), undefined, "no lapse read yet");
    await s.leadership.tick();
    assertEquals(s.leadership.unreadyStatus(), undefined, "the lease is live");
    s.at(s.lapse + TAKE_MARGIN_MS - 1);
    assertEquals(s.leadership.unreadyStatus(), undefined, "inside the margin");
    s.at(s.lapse + TAKE_MARGIN_MS);
    assertEquals(s.leadership.unreadyStatus(), {
      status: "feed_silent",
      reason: "no frame in the test, and its writer lease is past its lapse",
    });
    s.feed.silence = undefined;
    assertEquals(s.leadership.unreadyStatus(), undefined, "a frame arrived");
    s.feed.silence = "no frame in the test";
    // the holder renewed: the next tick reads a lapse still ahead
    s.lease.expiry = s.lapse + 2 * LEASE_HORIZON_MS;
    await s.leadership.tick();
    assertEquals(s.leadership.unreadyStatus(), undefined, "renewed");
  } finally {
    await s.leadership.stop();
  }
});

Deno.test("ServeLeadership.unreadyStatus: a silent follower past the lapse that is taking the lease, restoring before its take, or holding it is not feed_silent (swamp-club#5231)", async () => {
  const s = await quietFollower();
  const restore = hangingRefresh();
  const taking = Promise.withResolvers<"writer" | "follower">();
  try {
    s.feed.silence = "no frame in the test";
    await s.leadership.tick();
    s.at(s.lapse + TAKE_MARGIN_MS);
    assertEquals(s.leadership.unreadyStatus()?.status, "feed_silent");

    const takesBefore = s.lease.takes;
    s.lease.take = () => {
      s.lease.takes++;
      return taking.promise;
    };
    const ticked = s.leadership.tick();
    await waitFor(() => s.lease.takes > takesBefore, "the take under way");
    assertEquals(s.leadership.unreadyStatus(), undefined, "taking");
    taking.resolve("follower");
    await ticked;
    assertEquals(s.leadership.unreadyStatus()?.status, "feed_silent");

    s.lease.take = () => Promise.resolve("follower");
    s.restoreWith(restore.refreshCopy);
    const restored = s.leadership.tick();
    await waitFor(() => restore.state.calls === 1, "the restore under way");
    assertEquals(s.leadership.unreadyStatus(), undefined, "restoring");
    restore.end();
    await restored;
    assertEquals(s.leadership.unreadyStatus()?.status, "feed_silent");

    s.lease.hold = { fence: 3, lost: false };
    assertEquals(s.leadership.role, "follower");
    assertEquals(s.leadership.unreadyStatus(), undefined, "holding");
  } finally {
    taking.resolve("follower");
    restore.end();
    await s.leadership.stop();
  }
});

class TeamSocket {
  constructor(readonly leaderId: string | undefined) {}
  readyState: number = WebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  send() {}
  close() {
    this.readyState = WebSocket.CLOSED;
    this.onclose?.(new CloseEvent("close", { code: 1000 }));
  }
  heartbeat() {
    if (this.readyState === WebSocket.CONNECTING) {
      this.readyState = WebSocket.OPEN;
      this.onopen?.();
    }
    if (this.readyState !== WebSocket.OPEN) return;
    this.onmessage?.({
      data: JSON.stringify({
        type: "commits.subscribe",
        id: "follower-feed",
        payload: { changes: [], cursor: 0, head: 0, done: false },
      }),
    });
  }
}

Deno.test("ServeLeadership: when a team's leader freezes, some node answers /ready through the lapse, take and role flip, except while the take itself runs; a follower answers feed_silent only past the lapse (swamp-club#5231)", async () => {
  let t = 1_000_000;
  const clock = () => t;
  const LAPSE_AFTER_MS = SERVE_WRITER_LEASE_TTL_MS + WRITER_LEASE_CLOCK_SKEW_MS;
  const TAKE_MS = 3_000;
  const STEP_MS = 250;
  const store = memoryStore();
  const shared = { holder: "a", fence: 1, lapse: t + LAPSE_AFTER_MS };
  await nameLeader(store, 1, "a", "http://a.internal:9090");
  const promoting = Promise.withResolvers<void>();
  const took = Promise.withResolvers<void>();
  let takenAt: number | undefined;

  const node = (id: string) => {
    const sockets: TeamSocket[] = [];
    let fresh = 0;
    const built: { leadership?: ServeLeadership } = {};
    const feed = new FollowerFeed({
      link: {
        openSocket: () => {
          // the feed follows the leader its leadership just read
          const socket = new TeamSocket(
            built.leadership?.leader()?.instanceId,
          );
          sockets.push(socket);
          return { socket };
        },
      } as unknown as LeaderLink,
      peerToken: () => Promise.resolve("swamp-peer.k"),
      copyCursor: () => 0,
      apply: () => Promise.resolve(),
      onFresh: () => fresh++,
      now: clock,
    });
    const lease: LeadershipLease = {
      holdsCurrent: () => shared.holder === id,
      fence: () => shared.holder === id ? shared.fence : undefined,
      expiresAt: () => Promise.resolve(shared.lapse),
      // the store judges a lapse strictly
      take: () => {
        if (t <= shared.lapse) return Promise.resolve("follower");
        shared.holder = id;
        shared.fence++;
        shared.lapse = t + LAPSE_AFTER_MS;
        takenAt = t;
        took.resolve();
        return Promise.resolve("writer");
      },
    };
    const leadership = new ServeLeadership({
      instanceId: id,
      address: `http://${id}.internal:9090`,
      lease,
      store,
      feed,
      refreshCopy: () => Promise.resolve(),
      onLead: () => promoting.promise,
      onLostLead: () => Promise.resolve(),
      tickMs: 3_600_000,
      now: clock,
    });
    built.leadership = leadership;
    return {
      id,
      leadership,
      sockets,
      fresh: () => fresh,
      lastTick: t,
      ticking: undefined as Promise<void> | undefined,
    };
  };
  const followers = [node("b"), node("c")];
  // c ticks 5 s before b
  followers[1].lastTick = t - 5_000;
  for (const f of followers) await f.leadership.start("follower");

  const frozenAt = t + 30_000;
  const end = frozenAt + 90_000;
  let lastRenewal = t;
  let lastBeat = t;
  let flippedAt: number | undefined;
  let allDownSince: number | undefined;
  let longestAllDown = 0;
  let firstSilentAt: number | undefined;
  let frozenLapse: number | undefined;

  const sample = () => {
    const up = followers.filter((f) => {
      const unready = f.leadership.unreadyStatus();
      if (unready?.status === "feed_silent") firstSilentAt ??= t;
      return unready === undefined;
    }).length + (t < frozenAt ? 1 : 0);
    if (up > 0) {
      if (allDownSince !== undefined) {
        longestAllDown = Math.max(longestAllDown, t - allDownSince);
      }
      allDownSince = undefined;
    } else {
      allDownSince ??= t;
    }
  };

  try {
    while (t < end) {
      t += STEP_MS;
      const leader = followers.find((f) => f.leadership.role === "leader");
      if (t < frozenAt || leader !== undefined) {
        // the live leader renews at a third of its TTL and heartbeats every 5 s
        if (t - lastRenewal >= SERVE_WRITER_LEASE_TTL_MS / 3) {
          shared.lapse = t + LAPSE_AFTER_MS;
          lastRenewal = t;
        }
        if (t - lastBeat >= COMMIT_FEED_HEARTBEAT_MS) {
          lastBeat = t;
          const from = leader?.id ?? "a";
          for (const f of followers) {
            const socket = f.sockets.at(-1);
            if (f === leader || socket?.leaderId !== from) continue;
            const before = f.fresh();
            socket.heartbeat();
            if (socket.readyState !== WebSocket.OPEN) continue;
            await waitFor(() => f.fresh() > before, `${f.id}'s heartbeat`);
          }
        }
      } else {
        frozenLapse ??= shared.lapse;
      }
      sample();
      for (const f of followers) {
        if (f.ticking !== undefined) continue;
        // as #nextDelay: every tick, or just past the lapse when sooner
        const lapseTry = shared.lapse + TAKE_MARGIN_MS;
        const due = f.lastTick < lapseTry
          ? Math.min(f.lastTick + 10_000, lapseTry)
          : f.lastTick + 10_000;
        if (t < due) continue;
        f.lastTick = t;
        const ticking = f.leadership.tick();
        f.ticking = ticking;
        await Promise.race([ticking, took.promise]);
        if (shared.holder !== f.id) {
          await ticking;
          f.ticking = undefined;
        }
      }
      sample();
      const taker = followers.find((f) => f.id === shared.holder);
      if (
        taker !== undefined && takenAt !== undefined &&
        t >= takenAt + TAKE_MS && flippedAt === undefined
      ) {
        promoting.resolve();
        await taker.ticking;
        taker.ticking = undefined;
        flippedAt = t;
        assertEquals(taker.leadership.role, "leader");
        sample();
      }
    }
    if (allDownSince !== undefined) {
      longestAllDown = Math.max(longestAllDown, t - allDownSince);
    }
    assert(takenAt !== undefined && flippedAt !== undefined, "a follower led");
    assert(frozenLapse !== undefined);
    assert(
      takenAt > frozenLapse,
      `the take at ${takenAt} waited for the lapse at ${frozenLapse}`,
    );
    assert(
      longestAllDown <= flippedAt - takenAt,
      `every node answered 503 for ${longestAllDown} ms, past the take's ${
        flippedAt - takenAt
      } ms`,
    );
    assert(firstSilentAt !== undefined, "no follower answered feed_silent");
    assert(
      firstSilentAt >= frozenLapse + TAKE_MARGIN_MS,
      `feed_silent at ${firstSilentAt}, before the lapse at ${frozenLapse}`,
    );
    for (const f of followers) {
      assertEquals(
        f.leadership.unreadyStatus(),
        undefined,
        `${f.id} at the end`,
      );
    }
  } finally {
    promoting.resolve();
    for (const f of followers) await f.leadership.stop();
  }
});

Deno.test("ServeLeadership: a follower names each leader it reads, and none while the record cannot be read (swamp-club#6444)", async () => {
  const store = memoryStore();
  const named: string[] = [];
  const record = (instanceId: string, fence: number) =>
    store.put(
      SERVE_LEADER_KEY,
      serializeServeLeader({
        instanceId,
        fence,
        address: `https://${instanceId}.internal:9090`,
        since: "2026-10-29T00:00:00.000Z",
      }),
    );
  await record("a", 1);
  let unreadable = false;
  const leadership = new ServeLeadership({
    instanceId: "me",
    lease: new FakeLease(),
    store: {
      ...store,
      get: (key: string) =>
        unreadable
          ? Promise.reject(new Error("store unavailable"))
          : store.get(key),
    },
    refreshCopy: () => Promise.resolve(),
    leaderNamed: (id) => named.push(id),
    onLead: () => Promise.resolve(),
    onLostLead: () => Promise.resolve(),
    tickMs: 3_600_000,
  });
  await leadership.start("follower");
  try {
    assertEquals([...new Set(named)], ["a"]);
    named.length = 0;
    unreadable = true;
    await leadership.tick();
    assertEquals(named, []);
    unreadable = false;
    await record("b", 2);
    await leadership.tick();
    assertEquals([...new Set(named)], ["b"]);
  } finally {
    await leadership.stop();
  }
});

async function namesLeader(
  store: ControlPlaneStore,
  address?: string,
): Promise<void> {
  await store.put(
    SERVE_LEADER_KEY,
    serializeServeLeader({
      instanceId: "other",
      fence: 2,
      since: new Date().toISOString(),
      ...(address === undefined ? {} : { address }),
    }),
  );
}

Deno.test("ServeLeadership: a node booting on a trailing copy follows the feed without a restore, and is stale until a frame applies (swamp-club#6449)", async () => {
  const feed = new FakeFeed();
  const { lease, store, events, leadership } = setup({
    feed,
    copyTrails: () => true,
    trust: () => Promise.resolve(true),
  });
  lease.current = 2;
  await namesLeader(store, "http://10.0.0.2:9090");
  await leadership.start("follower");
  try {
    assertEquals(events, []);
    assertEquals(feed.followed, ["other"]);
    assertEquals(leadership.isStale(), true);
    leadership.markRefreshed();
    assertEquals(leadership.isStale(), false);
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership: a trailing copy whose feed never comes is restored by the next tick (swamp-club#6449)", async () => {
  const feed = new FakeFeed();
  const { lease, store, events, leadership } = setup({
    feed,
    copyTrails: () => true,
    trust: () => Promise.resolve(true),
  });
  lease.current = 2;
  await namesLeader(store, "http://10.0.0.2:9090");
  await leadership.start("follower");
  try {
    await leadership.tick();
    assertEquals(events, ["refresh"]);
    assertEquals(leadership.isStale(), false);
  } finally {
    await leadership.stop();
  }
});

Deno.test("ServeLeadership: a trailing copy is restored at boot when no feed can bring what it lacks (swamp-club#6449)", async () => {
  const withoutFeed = setup({ copyTrails: () => true });
  await namesLeader(withoutFeed.store, "http://10.0.0.2:9090");
  const feed = new FakeFeed();
  const withoutAddress = setup({ feed, copyTrails: () => true });
  await namesLeader(withoutAddress.store);
  for (const { events, leadership } of [withoutFeed, withoutAddress]) {
    await leadership.start("follower");
    try {
      assertEquals(events, ["refresh"]);
      assertEquals(leadership.isStale(), false);
    } finally {
      await leadership.stop();
    }
  }
});

Deno.test("ServeLeadership: a failed restore of a trailing copy leaves the node booted and stale (swamp-club#6449)", async () => {
  const { store, events, leadership } = setup({
    copyTrails: () => true,
    refreshFails: true,
  });
  await namesLeader(store);
  await leadership.start("follower");
  try {
    assertEquals(events, ["refresh"]);
    assertEquals(leadership.isStale(), true);
  } finally {
    await leadership.stop();
  }
});
