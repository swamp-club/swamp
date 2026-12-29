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

import {
  assert,
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import { LockTimeoutError } from "../../domain/datastore/distributed_lock.ts";
import { initializeLogging } from "../logging/logger.ts";
import type { LockAcquireReply, LockLease } from "./serve_datastore_client.ts";
import {
  closeServeLockClients,
  createServeLock,
  LOCK_CATCH_UP_MAX_COMMITS,
  LOCK_CATCH_UP_ROUNDS,
  ServeLeaseLapsedError,
  ServeLock,
  type ServeLockClient,
  type ServeLockTimers,
} from "./serve_lock.ts";
import { LockCatchUpBehindError } from "./serve_catch_up.ts";
import {
  registerServeUpstream,
  resetServeUpstreamBindingsForTesting,
} from "./serve_upstream_registry.ts";
import { ServeUpstreamTarget } from "../../domain/datastore_v3/serve_upstream.ts";
import {
  ServeLeaseLapsedRequestError,
  ServeUnreachableError,
  ServeUpstreamError,
} from "./serve_upstream_errors.ts";
import {
  clearServeUnreachableLatches,
  latchServeUnreachable,
  ServeDatastoreClient,
  serveUnreachableLatched,
} from "./serve_datastore_client.ts";
import {
  heldServeLeaseOf,
  noteServeLeaseReleased,
  quietServeLeaseForRelease,
  resetServeLeasesForTesting,
  resumeServeLease,
  serveLeaseReleasedByCommit,
  settleServeLeaseUnreleased,
} from "./serve_lease_registry.ts";
import { partitionOf } from "../../domain/datastore_v3/partition_key.ts";
import { ServeNotLeaderError } from "../../domain/datastore_v3/serve_leader.ts";
import { WRITER_LEASE_CLOCK_SKEW_MS } from "../../domain/datastore_v3/writer_lease.ts";
import {
  EXPLICIT_LEASE_RENEWAL_RESPONSE_MS,
  type ExplicitLease,
  noteUnrenewedLeases,
  resetUnrenewedLeasesForTesting,
} from "./explicit_model_leases.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { AsyncQueue } from "../stream/async_queue.ts";

await initializeLogging({});

const KEY = "data/aws/ec2/0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a01/.lock";

class FakeServe implements ServeLockClient {
  readonly baseUrl = "https://serve.test";
  readonly timeoutMs = 30_000;
  readonly calls: string[] = [];
  answers: Array<"held" | "acquired" | Error> = ["acquired"];
  renewal: "renew" | "expired" | Error = "renew";
  /** renewals left that never answer until their signal aborts */
  hangingRenewals = 0;
  /** runs as a hanging renewal is sent, after its deadline was armed */
  onHang: (() => void) | undefined;
  /** what a renewal waits for before it is answered */
  beforeRenewalAnswer: (() => Promise<void>) | undefined;
  renewalsAnswered = 0;
  /** a hanging renewal that never sees its abort, as a stuck connection might */
  renewalsIgnoreAbort = false;
  releaseError: Error | undefined;
  closed = 0;
  fence: number | undefined;
  floor: LockLease["floor"];
  #leases = 0;

  /** what a held answer says of its holder */
  heldReply: { heldBy?: string; holder?: unknown } = {};
  readonly budgets: (number | undefined)[] = [];
  /** runs as the grant is answered: the time the ask took */
  beforeGrant: (() => void) | undefined;
  /** how long ago the granted request was sent, as the real client says */
  sentElapsedMs: number | undefined;
  waitedMs: number | undefined;
  /** grants the team TTL when asked, as a serve a team can take over does */
  grantsTeamTtl = false;
  readonly teamTtls: (number | undefined)[] = [];
  readonly renewTtls: number[] = [];

  acquireLock(
    lockKey: string,
    ttlMs: number,
    waitMs: number,
    _signal?: AbortSignal,
    options: { readonly budgetMs?: number; readonly teamTtlMs?: number } = {},
  ): Promise<LockAcquireReply> {
    this.calls.push(`acquire ${lockKey} ttl=${ttlMs} wait=${waitMs}`);
    this.budgets.push(options.budgetMs);
    this.teamTtls.push(options.teamTtlMs);
    const answer = this.answers.length > 1
      ? this.answers.shift()!
      : this.answers[0];
    if (answer instanceof Error) return Promise.reject(answer);
    if (answer === "held") {
      return Promise.resolve({
        acquired: false,
        heldBy: "other",
        message: "held",
        ...this.heldReply,
      } as LockAcquireReply);
    }
    this.beforeGrant?.();
    return Promise.resolve({
      acquired: true,
      lease: this.#lease(
        this.grantsTeamTtl && options.teamTtlMs !== undefined
          ? options.teamTtlMs
          : ttlMs,
      ),
      ...(this.sentElapsedMs === undefined
        ? {}
        : { sentElapsedMs: this.sentElapsedMs }),
      ...(this.waitedMs === undefined ? {} : { waitedMs: this.waitedMs }),
    });
  }

  readonly renewDeadlines: (number | undefined)[] = [];

  renewLock(
    leaseId: string,
    ttlMs: number,
    signal?: AbortSignal,
    options: { readonly responseBaseMs?: number } = {},
  ): Promise<LockLease | undefined> {
    this.calls.push(`renew ${leaseId}`);
    this.renewTtls.push(ttlMs);
    this.renewDeadlines.push(options.responseBaseMs);
    if (this.hangingRenewals > 0) {
      this.hangingRenewals--;
      this.onHang?.();
      if (this.renewalsIgnoreAbort) return new Promise(() => {});
      return new Promise((_, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      });
    }
    const answer = async () => {
      if (this.beforeRenewalAnswer !== undefined) {
        await this.beforeRenewalAnswer();
      }
      this.renewalsAnswered++;
      if (this.renewal instanceof Error) throw this.renewal;
      return this.renewal === "expired"
        ? undefined
        : { ...this.#lease(ttlMs), leaseId };
    };
    return answer();
  }

  /** a release that never answers until its signal aborts */
  hangingRelease = false;

  releaseLock(leaseId: string, signal?: AbortSignal): Promise<boolean> {
    this.calls.push(`release ${leaseId}`);
    if (this.hangingRelease) {
      return new Promise((_, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      });
    }
    if (this.releaseError !== undefined) {
      return Promise.reject(this.releaseError);
    }
    return Promise.resolve(true);
  }

  close(): void {
    this.closed++;
  }

  #lease(ttlMs: number): LockLease {
    return {
      leaseId: `lease-${++this.#leases}`,
      lockKey: KEY,
      ttlMs,
      expiresAt: new Date(Date.now() + ttlMs).toISOString(),
      ...(this.fence === undefined ? {} : { fence: this.fence }),
      ...(this.floor === undefined ? {} : { floor: this.floor }),
    };
  }
}

function lock(
  serve: FakeServe,
  options: Partial<ConstructorParameters<typeof ServeLock>[0]> = {},
): ServeLock {
  return new ServeLock({
    client: () => serve,
    lockKey: KEY,
    maxWaitMs: 5_000,
    retryIntervalMs: 1,
    ...options,
  });
}

Deno.test("ServeLock.acquire: takes a lease at serve, catches up, and releases it once", async () => {
  const serve = new FakeServe();
  const order: string[] = [];
  const subject = lock(serve, {
    onAcquired: () => {
      order.push(`caught up after ${serve.calls.length} call(s)`);
      return Promise.resolve();
    },
  });
  await subject.acquire();
  assertEquals(subject.lease?.leaseId, "lease-1");
  assertEquals(order, ["caught up after 1 call(s)"]);
  const info = await subject.inspect();
  assertEquals(info?.nonce, "lease-1");
  assertEquals(info?.hostname, "serve.test");
  await subject.release();
  await subject.release();
  assertEquals(
    serve.calls.filter((call) => call.startsWith("release")),
    ["release lease-1"],
  );
  assertEquals(serve.closed, 1);
  assertEquals(await subject.inspect(), null);
  assertEquals(await subject.forceRelease("lease-1"), false);
});

Deno.test("ServeLock.acquire: asks again while the lock is held, then takes it", async () => {
  const serve = new FakeServe();
  serve.answers = ["held", "held", "acquired"];
  const subject = lock(serve, { requestWaitMs: 0 });
  await subject.acquire();
  try {
    assertEquals(
      serve.calls.filter((call) => call.startsWith("acquire")).length,
      3,
    );
  } finally {
    await subject.release();
  }
});

Deno.test("ServeLock.acquire: still held after maxWaitMs is a LockTimeoutError naming no other principal", async () => {
  const serve = new FakeServe();
  serve.answers = ["held"];
  const subject = lock(serve, { maxWaitMs: 30, displayKey: "ns/" + KEY });
  const error = await assertRejects(() => subject.acquire(), LockTimeoutError);
  assertEquals(error.lockKey, "ns/" + KEY);
  assertStringIncludes(
    error.message,
    "held at serve serve.test by another caller",
  );
  assertEquals(serve.closed, 1);
  assertEquals(subject.lease, undefined);
});

Deno.test("ServeLock.acquire: each request asks serve to wait within the request timeout and the time left", async () => {
  const serve = new FakeServe();
  const subject = lock(serve, { maxWaitMs: 60_000 });
  await subject.acquire();
  await subject.release();
  // Ten seconds at most per request, below half the 30s request timeout.
  assertStringIncludes(serve.calls[0], "wait=10000");
  // swamp's own command lease, and the shorter one a team serve may grant
  assertStringIncludes(serve.calls[0], "ttl=30000");
  assertEquals(serve.teamTtls, [10_000]);
});

Deno.test("ServeLock: a lease serve granted at the team TTL is renewed at it", async () => {
  resetServeLeasesForTesting();
  const serve = new FakeServe();
  serve.grantsTeamTtl = true;
  const subject = lock(serve, { ttlMs: 3_000, teamTtlMs: 300 });
  await subject.acquire();
  try {
    assertEquals(subject.lease?.ttlMs, 300);
    await waitFor(() => serve.renewTtls.length >= 1, "a renewal");
    assertEquals(serve.renewTtls[0], 300);
  } finally {
    await subject.release();
  }
});

Deno.test("ServeLock: an explicit TTL asks no team TTL", async () => {
  const serve = new FakeServe();
  const subject = lock(serve, { ttlMs: 3_000 });
  await subject.acquire();
  await subject.release();
  assertEquals(serve.teamTtls, [undefined]);
});

Deno.test("ServeLock.acquire: serve unreachable is thrown as it is, so the command exits 75", async () => {
  const serve = new FakeServe();
  serve.answers = [
    new ServeUnreachableError(serve.baseUrl, "never", new Error("refused")),
  ];
  const subject = lock(serve);
  await assertRejects(() => subject.acquire(), ServeUnreachableError);
  assertEquals(serve.closed, 1);
});

Deno.test("ServeLock.acquire: a catch-up that fails releases the lease and rejects", async () => {
  const serve = new FakeServe();
  const subject = lock(serve, {
    onAcquired: () => Promise.reject(new Error("catch-up failed")),
  });
  const error = await assertRejects(() => subject.acquire());
  assertInstanceOf(error, Error);
  assertEquals(error.message, "catch-up failed");
  assert(serve.calls.includes("release lease-1"));
  assertEquals(subject.lease, undefined);
});

Deno.test("ServeLock: renews the lease at a third of its TTL while held", async () => {
  const serve = new FakeServe();
  const subject = lock(serve, { ttlMs: 30 });
  await subject.acquire();
  try {
    await waitFor(
      () => serve.calls.filter((call) => call.startsWith("renew")).length >= 2,
      "two renewals",
    );
  } finally {
    await subject.release();
  }
});

Deno.test("ServeLock: a lease serve says expired stops renewing; release still ends the hold", async () => {
  const serve = new FakeServe();
  serve.renewal = "expired";
  const subject = lock(serve, { ttlMs: 30 });
  await subject.acquire();
  await waitFor(
    () => serve.calls.some((call) => call.startsWith("renew")),
    "a renewal",
  );
  const renewals = serve.calls.filter((call) => call.startsWith("renew"))
    .length;
  await subject.release();
  assertEquals(
    serve.calls.filter((call) => call.startsWith("renew")).length,
    renewals,
  );
  assertEquals(serve.closed, 1);
});

Deno.test("ServeLock.release: a release serve cannot be told of is left to the lease's TTL", async () => {
  const serve = new FakeServe();
  serve.releaseError = new ServeUnreachableError(
    serve.baseUrl,
    "never",
    new Error("refused"),
  );
  const subject = lock(serve);
  await subject.acquire();
  await subject.release();
  assertEquals(subject.lease, undefined);
  assertEquals(serve.closed, 1);
});

Deno.test("ServeLock.withLock: holds the lease for the callback only", async () => {
  const serve = new FakeServe();
  const subject = lock(serve);
  const inside = await subject.withLock(() =>
    Promise.resolve(subject.lease?.leaseId)
  );
  assertEquals(inside, "lease-1");
  assertEquals(subject.lease, undefined);
  assert(serve.calls.includes("release lease-1"));
});

const ROOT = "/checkout/.swamp/datastore";
const PARTITION = partitionOf({
  kind: "model",
  type: ModelType.create("aws/ec2"),
  id: "0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a01",
});

Deno.test("ServeLock: a fenced lease is registered once acquire succeeds, and released from the registry", async () => {
  resetServeLeasesForTesting();
  const serve = new FakeServe();
  serve.fence = 4;
  serve.floor = [{ name: "vpc", highWater: 9 }];
  let seenDuringCatchUp: unknown = "unset";
  const subject = lock(serve, {
    root: ROOT,
    onAcquired: () => {
      seenDuringCatchUp = heldServeLeaseOf(ROOT, PARTITION);
      return Promise.resolve();
    },
  });
  await subject.acquire();
  assertEquals(seenDuringCatchUp, undefined);
  const { remainingMs: _, ...held } = heldServeLeaseOf(ROOT, PARTITION)!;
  assertEquals(held, {
    leaseId: "lease-1",
    fence: 4,
    floor: [{ name: "vpc", highWater: 9 }],
  });
  await subject.release();
  assertEquals(heldServeLeaseOf(ROOT, PARTITION), undefined);
});

Deno.test("ServeLock: a failed catch-up registers nothing", async () => {
  resetServeLeasesForTesting();
  const serve = new FakeServe();
  serve.fence = 1;
  const subject = lock(serve, {
    root: ROOT,
    onAcquired: () => Promise.reject(new Error("catch-up failed")),
  });
  await assertRejects(() => subject.acquire(), Error, "catch-up failed");
  assertEquals(heldServeLeaseOf(ROOT, PARTITION), undefined);
});

Deno.test("ServeLock: an unfenced lease (an older serve) is not registered, and its expiry only stops renewing", async () => {
  resetServeLeasesForTesting();
  const serve = new FakeServe();
  serve.renewal = "expired";
  const lost: Error[] = [];
  const subject = lock(serve, {
    root: ROOT,
    ttlMs: 30,
    onLost: (error) => lost.push(error),
  });
  await subject.acquire();
  assertEquals(heldServeLeaseOf(ROOT, PARTITION), undefined);
  await waitFor(
    () => serve.calls.some((call) => call.startsWith("renew")),
    "a renewal",
  );
  await subject.release();
  assertEquals(lost, []);
});

for (
  const [label, renewal] of [
    ["serve says it expired", "expired"],
    [
      "serve refuses the renewal",
      new ServeUpstreamError(403, "forbidden", "run was revoked"),
    ],
  ] as const
) {
  Deno.test(`ServeLock: a fenced lease lapses once when ${label}, and leaves the registry`, async () => {
    resetServeLeasesForTesting();
    const serve = new FakeServe();
    serve.fence = 2;
    serve.renewal = renewal;
    const lost: ServeLeaseLapsedError[] = [];
    const subject = lock(serve, {
      root: ROOT,
      ttlMs: 30,
      onLost: (error) => lost.push(error),
    });
    await subject.acquire();
    await waitFor(() => lost.length > 0, "the lapse");
    assertEquals(lost.length, 1);
    assertInstanceOf(lost[0], ServeLeaseLapsedError);
    assertStringIncludes(lost[0].message, KEY);
    assertEquals(heldServeLeaseOf(ROOT, PARTITION), undefined);
    await subject.release();
    assertEquals(lost.length, 1);
  });
}

Deno.test("ServeLock: a fenced lease that cannot be renewed before its local deadline lapses, by the local clock", async () => {
  resetServeLeasesForTesting();
  const serve = new FakeServe();
  serve.fence = 2;
  serve.renewal = new ServeUnreachableError(
    "https://serve.test",
    "maybe",
    new Error("connection refused"),
  );
  let monotonic = 0;
  const lost: Error[] = [];
  const subject = lock(serve, {
    root: ROOT,
    ttlMs: 60,
    // Serve's wall clock is far off; only the local monotonic one counts.
    now: () => Date.now() + 3_600_000,
    monotonic: () => monotonic,
    onLost: (error) => lost.push(error),
  });
  await subject.acquire();
  monotonic = 1_000;
  await waitFor(() => lost.length > 0, "the lapse");
  assertStringIncludes(lost[0].message, "could not be renewed in time");
  assertEquals(heldServeLeaseOf(ROOT, PARTITION), undefined);
  try {
    const next = new ServeDatastoreClient({
      baseUrl: serve.baseUrl,
      fetch: () => Promise.reject(new Error("never sent")),
    });
    const error = await assertRejects(
      () => next.changes(0, new AbortController().signal),
      ServeLeaseLapsedRequestError,
    );
    assertEquals(error.sent, "never");
  } finally {
    clearServeUnreachableLatches();
  }
  await subject.release();
});

Deno.test("ServeLock: a lease granted to a request sent long after the ask (a re-acquire) is timed from that send, so it neither lapses nor stops the command's requests, and its release is sent", async () => {
  resetServeLeasesForTesting();
  clearServeUnreachableLatches();
  const serve = new FakeServe();
  serve.fence = 2;
  let monotonic = 0;
  serve.beforeGrant = () => monotonic += 34_500;
  serve.sentElapsedMs = 18_600;
  const lost: Error[] = [];
  const subject = lock(serve, {
    root: ROOT,
    ttlMs: 30_000,
    monotonic: () => monotonic,
    onLost: (error) => lost.push(error),
  });
  try {
    await subject.acquire();
    const leaseId = heldServeLeaseOf(ROOT, PARTITION)?.leaseId;
    assert(leaseId !== undefined, "the lease is held");
    // a deadline already due would be a zero-delay timer armed before this one
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(lost, []);
    assertEquals(serveUnreachableLatched(serve.baseUrl), false);
    await subject.release();
    assert(serve.calls.includes(`release ${leaseId}`));
    assertEquals(lost, []);
  } finally {
    clearServeUnreachableLatches();
  }
});

Deno.test("ServeLock: a lease whose granted request was the first ask, answered past its local deadline, is timed from that send and lapses", async () => {
  resetServeLeasesForTesting();
  clearServeUnreachableLatches();
  const serve = new FakeServe();
  serve.fence = 2;
  let monotonic = 0;
  serve.beforeGrant = () => monotonic += 29_000;
  serve.sentElapsedMs = 29_000;
  const lost: Error[] = [];
  const subject = lock(serve, {
    root: ROOT,
    ttlMs: 30_000,
    monotonic: () => monotonic,
    onLost: (error) => lost.push(error),
  });
  try {
    await subject.acquire();
    await waitFor(() => lost.length > 0, "the lapse");
    assertStringIncludes(lost[0].message, "could not be renewed in time");
    assertEquals(serveUnreachableLatched(serve.baseUrl), true);
    await subject.release();
  } finally {
    clearServeUnreachableLatches();
  }
});

Deno.test("ServeLock: a 10 s lease serve granted after holding a contended request 9.5 s is timed from the send plus that hold, so it does not lapse on arrival", async () => {
  resetServeLeasesForTesting();
  clearServeUnreachableLatches();
  const serve = new FakeServe();
  serve.fence = 2;
  let monotonic = 0;
  serve.beforeGrant = () => monotonic += 9_600;
  serve.sentElapsedMs = 9_600;
  serve.waitedMs = 9_500;
  const lost: Error[] = [];
  const subject = lock(serve, {
    root: ROOT,
    ttlMs: 10_000,
    monotonic: () => monotonic,
    onLost: (error) => lost.push(error),
  });
  try {
    await subject.acquire();
    // a deadline already due would be a zero-delay timer armed before this one
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(lost, []);
    assertEquals(serveUnreachableLatched(serve.baseUrl), false);
    await subject.release();
  } finally {
    clearServeUnreachableLatches();
  }
});

Deno.test("ServeLock: a hold serve claims beyond what has passed here counts only what has passed, so the lease still lapses unrenewed", async () => {
  resetServeLeasesForTesting();
  clearServeUnreachableLatches();
  const serve = new FakeServe();
  serve.fence = 2;
  // renewals never answer, so only the local deadline ends the lease
  serve.hangingRenewals = 1_000;
  let monotonic = 0;
  serve.beforeGrant = () => monotonic += 500;
  serve.sentElapsedMs = 500;
  serve.waitedMs = 10_000_000;
  const lost: Error[] = [];
  const subject = lock(serve, {
    root: ROOT,
    ttlMs: 1_000,
    monotonic: () => monotonic,
    onLost: (error) => lost.push(error),
  });
  try {
    await subject.acquire();
    await waitFor(() => lost.length > 0, "the lapse");
    assertStringIncludes(lost[0].message, "could not be renewed in time");
    await subject.release();
  } finally {
    clearServeUnreachableLatches();
  }
});

/** timers fire in due order only as the test advances it, so no stall reorders them */
class ManualClock implements ServeLockTimers {
  now = 0;
  readonly #timers = new Set<{ fn: () => void; at: number; every?: number }>();

  get pending(): number {
    return this.#timers.size;
  }

  setTimeout(fn: () => void, ms: number): () => void {
    return this.#arm({ fn, at: this.now + ms });
  }

  setInterval(fn: () => void, ms: number): () => void {
    return this.#arm({ fn, at: this.now + ms, every: ms });
  }

  advanceTo(end: number): void {
    while (true) {
      const [next] = [...this.#timers].filter((timer) => timer.at <= end)
        .sort((a, b) => a.at - b.at);
      if (next === undefined) break;
      this.now = next.at;
      if (next.every === undefined) this.#timers.delete(next);
      else next.at += next.every;
      next.fn();
    }
    this.now = end;
  }

  #arm(timer: { fn: () => void; at: number; every?: number }): () => void {
    this.#timers.add(timer);
    return () => this.#timers.delete(timer);
  }
}

const LATE_GRANT_TTL_MS = 3_000;
/** the TTL less the lock's margin of a tenth */
const LATE_GRANT_DEADLINE = 2_700;

/** a grant that leaves less than one interval before the local deadline */
function lateGrant(serve: FakeServe, clock: ManualClock) {
  serve.fence = 2;
  serve.beforeGrant = () => clock.now += 1_800;
  serve.sentElapsedMs = 1_800;
  return {
    ttlMs: LATE_GRANT_TTL_MS,
    timers: clock,
    monotonic: () => clock.now,
  };
}

Deno.test("ServeLock: a lease granted late in its window is renewed before its local deadline, not lost to the first interval tick", async () => {
  resetServeLeasesForTesting();
  clearServeUnreachableLatches();
  const serve = new FakeServe();
  const clock = new ManualClock();
  serve.beforeRenewalAnswer = () =>
    new Promise((resolve) => clock.setTimeout(resolve, 200));
  const lost: Error[] = [];
  const subject = lock(serve, {
    root: ROOT,
    ...lateGrant(serve, clock),
    onLost: (error) => lost.push(error),
  });
  try {
    await subject.acquire();
    const granted = subject.lease;
    clock.advanceTo(LATE_GRANT_DEADLINE - 1);
    assertEquals(renewals(serve), 1);
    await waitFor(() => subject.lease !== granted, "the renewed lease");
    clock.advanceTo(LATE_GRANT_DEADLINE + 1);
    assertEquals(lost, []);
    assert(heldServeLeaseOf(ROOT, PARTITION) !== undefined, "still held");
  } finally {
    await subject.release();
    clearServeUnreachableLatches();
  }
});

Deno.test("ServeLock: the early renewal of a late grant never extends a lease serve has revoked", async () => {
  resetServeLeasesForTesting();
  clearServeUnreachableLatches();
  const serve = new FakeServe();
  const clock = new ManualClock();
  serve.renewal = "expired";
  const lost: Error[] = [];
  const subject = lock(serve, {
    root: ROOT,
    ...lateGrant(serve, clock),
    onLost: (error) => lost.push(error),
  });
  try {
    await subject.acquire();
    clock.advanceTo(LATE_GRANT_DEADLINE - 1);
    await waitFor(() => lost.length > 0, "the lapse");
    assertStringIncludes(lost[0].message, "serve no longer holds it");
    clock.advanceTo(LATE_GRANT_DEADLINE + LATE_GRANT_TTL_MS);
    assertEquals(heldServeLeaseOf(ROOT, PARTITION), undefined);
    assertEquals(serve.calls.filter((c) => c.startsWith("renew")).length, 1);
  } finally {
    await subject.release();
    clearServeUnreachableLatches();
  }
});

Deno.test("ServeLock: a late grant's early renewal is refused by serve: the lease lapses at once and is never renewed again", async () => {
  resetServeLeasesForTesting();
  clearServeUnreachableLatches();
  const serve = new FakeServe();
  const clock = new ManualClock();
  serve.renewal = new ServeUpstreamError(403, "forbidden", "revoked");
  const lost: Error[] = [];
  const subject = lock(serve, {
    root: ROOT,
    ...lateGrant(serve, clock),
    onLost: (error) => lost.push(error),
  });
  try {
    await subject.acquire();
    clock.advanceTo(LATE_GRANT_DEADLINE - 1);
    await waitFor(() => lost.length > 0, "the lapse");
    assertStringIncludes(lost[0].message, "serve refused its renewal");
    clock.advanceTo(LATE_GRANT_DEADLINE + LATE_GRANT_TTL_MS);
    assertEquals(serve.calls.filter((c) => c.startsWith("renew")).length, 1);
  } finally {
    await subject.release();
    clearServeUnreachableLatches();
  }
});

Deno.test("ServeLock: a hold released before a late grant's early renewal is due sends no renewal and leaves no timer", async () => {
  resetServeLeasesForTesting();
  clearServeUnreachableLatches();
  const serve = new FakeServe();
  const clock = new ManualClock();
  const subject = lock(serve, {
    root: ROOT,
    ...lateGrant(serve, clock),
  });
  await subject.acquire();
  await subject.release();
  assertEquals(clock.pending, 0);
  assertEquals(serve.calls.filter((c) => c.startsWith("renew")), []);
  clearServeUnreachableLatches();
});

Deno.test("ServeLock: a lease granted early in its window renews only at the interval", async () => {
  resetServeLeasesForTesting();
  const serve = new FakeServe();
  serve.fence = 2;
  const subject = lock(serve, { root: ROOT, ttlMs: 3_000, monotonic: () => 0 });
  await subject.acquire();
  const leaseId = subject.lease!.leaseId;
  // quieted before the first interval tick: an early renewal would be the
  // only one that could have gone
  await quietServeLeaseForRelease(leaseId);
  await subject.release();
  assertEquals(serve.calls.filter((c) => c.startsWith("renew")), []);
});

/** intervals fire only when the test says and timeouts never, so no stall lapses a lease */
class ManualTimers implements ServeLockTimers {
  readonly #intervals = new Set<() => void>();
  intervalMs = 0;
  timeoutsArmed = 0;

  setTimeout(): () => void {
    this.timeoutsArmed++;
    return () => {};
  }

  setInterval(fn: () => void, ms: number): () => void {
    this.intervalMs = ms;
    this.#intervals.add(fn);
    return () => this.#intervals.delete(fn);
  }

  fireIntervals(): void {
    for (const fn of [...this.#intervals]) fn();
  }
}

Deno.test("ServeLock: a renewed fenced lease keeps its fence and floor", async () => {
  resetServeLeasesForTesting();
  const serve = new FakeServe();
  serve.fence = 5;
  serve.floor = [{ name: "vpc", highWater: 1 }];
  const timers = new ManualTimers();
  const subject = lock(serve, { root: ROOT, ttlMs: 1_500, timers });
  await subject.acquire();
  serve.fence = undefined;
  serve.floor = undefined;
  // a tick while a renewal is in flight is skipped, so tick until two went
  await waitFor(() => {
    timers.fireIntervals();
    return serve.calls.filter((call) => call.startsWith("renew")).length >= 2;
  }, "two renewals");
  assertEquals(subject.lease?.fence, 5);
  assertEquals(subject.lease?.floor, [{ name: "vpc", highWater: 1 }]);
  await subject.release();
});

function localLock(events: string[]) {
  return {
    acquire: () => {
      events.push("local acquire");
      return Promise.resolve();
    },
    release: () => {
      events.push("local release");
      return Promise.resolve();
    },
    withLock: <T>(fn: () => Promise<T>) => fn(),
    inspect: () => Promise.resolve(null),
    forceRelease: () => Promise.resolve(false),
  };
}

Deno.test("ServeLock: a recorded explicit lease is adopted, renewed for its hold, registered, and left held at release", async () => {
  resetServeLeasesForTesting();
  const serve = new FakeServe();
  const events: string[] = [];
  const explicit = {
    leaseId: "0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a55",
    lockKey: KEY,
    fence: 9,
    holdMs: 1_800_000,
    expiresAt: "2026-10-29T12:30:00.000Z",
    floor: [{ name: "vpc", highWater: 4 }],
  };
  const subject = lock(serve, {
    root: ROOT,
    adopt: () => Promise.resolve(explicit),
    localLock: () => localLock(events),
  });
  await subject.acquire();
  assertEquals(serve.calls, [`renew ${explicit.leaseId}`]);
  const { remainingMs: _, ...held } = heldServeLeaseOf(ROOT, PARTITION)!;
  assertEquals(held, {
    leaseId: explicit.leaseId,
    fence: 9,
    floor: explicit.floor,
  });
  await subject.release();
  // Never released at serve, and still registered: the lease outlives the
  // command, and the process's other commits still name it.
  assertEquals(serve.calls.filter((call) => call.startsWith("release")), []);
  assertEquals(heldServeLeaseOf(ROOT, PARTITION)?.leaseId, explicit.leaseId);
  assertEquals(events, ["local acquire", "local release"]);
});

Deno.test("ServeLock: a recorded explicit lease serve ended is forgotten, and the lock is taken as usual", async () => {
  resetServeLeasesForTesting();
  const serve = new FakeServe();
  serve.renewal = "expired";
  serve.fence = 2;
  const events: string[] = [];
  const forgotten: string[] = [];
  const subject = lock(serve, {
    root: ROOT,
    adopt: () =>
      Promise.resolve({
        leaseId: "0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a56",
        lockKey: KEY,
        fence: 1,
        holdMs: 60_000,
        expiresAt: "2026-10-29T12:30:00.000Z",
        floor: [],
      }),
    forget: (leaseId) => {
      forgotten.push(leaseId);
      return Promise.resolve();
    },
    localLock: () => localLock(events),
  });
  await subject.acquire();
  assertEquals(forgotten, ["0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a56"]);
  assert(serve.calls.some((call) => call.startsWith("acquire")));
  assertEquals(events, ["local acquire", "local release"]);
  await subject.release();
  assert(serve.calls.includes("release lease-1"));
});

Deno.test("ServeLock: offline, a recorded explicit lease is adopted on the local lock without asking serve, and registered (swamp-club#4195)", async () => {
  resetServeLeasesForTesting();
  const serve = new FakeServe();
  const events: string[] = [];
  const now = Date.parse("2026-10-30T10:00:00.000Z");
  const explicit = {
    leaseId: "0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a56",
    lockKey: KEY,
    fence: 11,
    holdMs: 3_600_000,
    expiresAt: new Date(now + 3_600_000).toISOString(),
    floor: [{ name: "vpc", highWater: 2 }],
  };
  const subject = lock(serve, {
    root: ROOT,
    now: () => now,
    adopt: () => Promise.resolve(explicit),
    localLock: () => localLock(events),
    offline: () => ({ skewMs: 10_000 }),
  });
  await subject.acquire();
  assertEquals(serve.calls, []);
  assertEquals(subject.lease?.fence, 11);
  assertEquals(heldServeLeaseOf(ROOT, PARTITION)?.leaseId, explicit.leaseId);
  await subject.release();
  assertEquals(serve.calls, []);
  assertEquals(events, ["local acquire", "local release"]);
});

Deno.test("ServeLock: offline, a lease past its end by serve's clock, or none, holds the local lock only (swamp-club#4195)", async () => {
  resetServeLeasesForTesting();
  const serve = new FakeServe();
  const events: string[] = [];
  const now = Date.parse("2026-10-30T10:00:00.000Z");
  const explicit = {
    leaseId: "0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a57",
    lockKey: KEY,
    fence: 12,
    holdMs: 3_600_000,
    // Live by this clock, not by serve's, which runs a minute ahead.
    expiresAt: new Date(now + 30_000).toISOString(),
    floor: [],
  };
  const subject = lock(serve, {
    root: ROOT,
    now: () => now,
    adopt: () => Promise.resolve(explicit),
    localLock: () => localLock(events),
    offline: () => ({ clockOffsetMs: 60_000, skewMs: 10_000 }),
  });
  await subject.acquire();
  assertEquals(subject.lease, undefined);
  assertEquals(heldServeLeaseOf(ROOT, PARTITION), undefined);
  await subject.release();
  assertEquals(serve.calls, []);
  assertEquals(events, ["local acquire", "local release"]);
});

Deno.test("ServeLock: offline, the work under an adopted lease is cancelled when its recorded end passes (swamp-club#4195)", async () => {
  resetServeLeasesForTesting();
  const serve = new FakeServe();
  let lost: ServeLeaseLapsedError | undefined;
  const subject = lock(serve, {
    root: ROOT,
    adopt: () =>
      Promise.resolve({
        leaseId: "0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a58",
        lockKey: KEY,
        fence: 13,
        holdMs: 3_600_000,
        expiresAt: new Date(Date.now() + 10_050).toISOString(),
        floor: [],
      }),
    localLock: () => localLock([]),
    offline: () => ({ skewMs: 10_000 }),
    onLost: (error) => lost = error,
  });
  await subject.acquire();
  await waitFor(() => lost !== undefined, "the offline lease to run out");
  assertInstanceOf(lost, ServeLeaseLapsedError);
  assertEquals(heldServeLeaseOf(ROOT, PARTITION), undefined);
  await subject.release();
});

const NOW = Date.parse("2026-10-30T10:00:00.000Z");

function recordedLease(expiresInMs: number): ExplicitLease {
  return {
    leaseId: crypto.randomUUID(),
    lockKey: KEY,
    fence: 21,
    holdMs: 3_600_000,
    expiresAt: new Date(NOW + expiresInMs).toISOString(),
    floor: [],
  };
}

/** a lock on a recorded lease whose first contact may take it offline */
function offlineCapableLock(serve: FakeServe, explicit: ExplicitLease) {
  const wentOffline: ServeUnreachableError[] = [];
  const subject = lock(serve, {
    root: ROOT,
    now: () => NOW,
    adopt: () => Promise.resolve(explicit),
    localLock: () => localLock([]),
    onUnreachable: (error) => {
      wentOffline.push(error);
      return true;
    },
    offline: () =>
      wentOffline.length === 0
        ? undefined
        : { skewMs: WRITER_LEASE_CLOCK_SKEW_MS },
  });
  return { subject, wentOffline };
}

Deno.test("ServeLock: a re-adoption refused as not the leader in flight goes offline while the recorded lease is live", async () => {
  resetServeLeasesForTesting();
  resetUnrenewedLeasesForTesting();
  const serve = new FakeServe();
  serve.renewal = new ServeNotLeaderError(undefined, false, true);
  const explicit = recordedLease(3_600_000);
  const { subject, wentOffline } = offlineCapableLock(serve, explicit);
  await subject.acquire();
  try {
    assertEquals(serve.calls, [`renew ${explicit.leaseId}`]);
    assertEquals(wentOffline.length, 1);
    assertEquals(subject.lease?.leaseId, explicit.leaseId);
    assertEquals(heldServeLeaseOf(ROOT, PARTITION)?.fence, 21);
  } finally {
    await subject.release();
  }
});

Deno.test("ServeLock: a re-adoption refused as not the leader in flight is thrown once the recorded lease is within the skew of its end", async () => {
  resetServeLeasesForTesting();
  resetUnrenewedLeasesForTesting();
  const serve = new FakeServe();
  serve.renewal = new ServeNotLeaderError(undefined, false, true);
  const { subject, wentOffline } = offlineCapableLock(
    serve,
    recordedLease(WRITER_LEASE_CLOCK_SKEW_MS - 1_000),
  );
  const error = await assertRejects(
    () => subject.acquire(),
    ServeNotLeaderError,
  );
  assert(error.inFlight);
  assertEquals(wentOffline, []);
  assertEquals(subject.lease, undefined);
});

for (
  const [label, failure] of [
    [
      "unreachable",
      new ServeUnreachableError(
        "https://serve.test",
        "never",
        new Error("refused"),
      ),
    ],
    ["not the leader", new ServeNotLeaderError(undefined)],
    [
      "not the leader in flight",
      new ServeNotLeaderError(undefined, false, true),
    ],
    [
      "timed out",
      new DOMException("signal timed out", "TimeoutError"),
    ],
  ] as const
) {
  Deno.test(`ServeLock: a live recorded lease the bind could not renew (${label}) goes offline without asking serve again`, async () => {
    resetServeLeasesForTesting();
    resetUnrenewedLeasesForTesting();
    const serve = new FakeServe();
    const explicit = recordedLease(3_600_000);
    noteUnrenewedLeases(ROOT, serve.baseUrl, [{
      lease: explicit,
      error: failure,
    }]);
    const { subject, wentOffline } = offlineCapableLock(serve, explicit);
    await subject.acquire();
    try {
      assertEquals(serve.calls, []);
      assertEquals(wentOffline.length, 1);
      assertEquals(subject.lease?.leaseId, explicit.leaseId);
    } finally {
      await subject.release();
    }
  });
}

Deno.test("ServeLock: a recorded lease the bind could not renew that is within the skew of its end asks serve as before", async () => {
  resetServeLeasesForTesting();
  resetUnrenewedLeasesForTesting();
  const serve = new FakeServe();
  const explicit = recordedLease(WRITER_LEASE_CLOCK_SKEW_MS - 1_000);
  noteUnrenewedLeases(ROOT, serve.baseUrl, [{
    lease: explicit,
    error: new ServeUnreachableError(serve.baseUrl, "never", new Error("x")),
  }]);
  const { subject, wentOffline } = offlineCapableLock(serve, explicit);
  await subject.acquire();
  try {
    assertEquals(serve.calls, [`renew ${explicit.leaseId}`]);
    assertEquals(wentOffline, []);
  } finally {
    await subject.release();
  }
});

Deno.test("ServeLock: a recorded lease is re-adopted with the short renewal deadline; a command's own lease renews with the client's", async () => {
  resetServeLeasesForTesting();
  resetUnrenewedLeasesForTesting();
  const adopting = new FakeServe();
  const explicit = recordedLease(3_600_000);
  const adopted = lock(adopting, {
    root: ROOT,
    now: () => NOW,
    adopt: () => Promise.resolve(explicit),
    localLock: () => localLock([]),
  });
  await adopted.acquire();
  await adopted.release();
  assertEquals(adopting.renewDeadlines, [EXPLICIT_LEASE_RENEWAL_RESPONSE_MS]);
  assertEquals(EXPLICIT_LEASE_RENEWAL_RESPONSE_MS, 3_000);

  const own = new FakeServe();
  const subject = lock(own, { ttlMs: 30 });
  await subject.acquire();
  try {
    await waitFor(() => own.renewDeadlines.length >= 1, "a renewal");
    assertEquals(own.renewDeadlines[0], undefined);
  } finally {
    await subject.release();
  }
});

Deno.test("ServeLock.acquire: an abort between asks stops the wait with its reason and holds no lease", async () => {
  const serve = new FakeServe();
  serve.answers = ["held"];
  const abort = new AbortController();
  const asked = serve.acquireLock.bind(serve);
  serve.acquireLock = (lockKey, ttlMs, waitMs) => {
    const reply = asked(lockKey, ttlMs, waitMs);
    abort.abort(new Error("run cancelled"));
    return reply;
  };
  const subject = lock(serve, { requestWaitMs: 0, maxWaitMs: 60_000 });
  await assertRejects(
    () => subject.acquire(abort.signal),
    Error,
    "run cancelled",
  );
  assertEquals(
    serve.calls.filter((call) => call.startsWith("acquire")).length,
    1,
  );
  assertEquals(subject.lease, undefined);
  assertEquals(serve.closed, 1);
});

/**
 * one tick sends a renewal that hangs and the next comes an interval later:
 * the runtime fires the renewal's shorter deadline first, however late both are
 */
async function assertHungRenewalAbandoned(ignoresAbort: boolean) {
  resetServeLeasesForTesting();
  const serve = new FakeServe();
  serve.fence = 2;
  serve.hangingRenewals = 1;
  serve.renewalsIgnoreAbort = ignoresAbort;
  const timers = new ManualTimers();
  const renewals = () =>
    serve.calls.filter((call) => call.startsWith("renew")).length;
  const nextTick = Promise.withResolvers<void>();
  serve.onHang = () => {
    setTimeout(() => {
      timers.fireIntervals();
      nextTick.resolve();
    }, timers.intervalMs);
  };
  const lost: Error[] = [];
  const subject = lock(serve, {
    root: ROOT,
    ttlMs: 1_500,
    timers,
    monotonic: () => 0,
    onLost: (error) => lost.push(error),
  });
  await subject.acquire();
  try {
    const armed = timers.timeoutsArmed;
    timers.fireIntervals();
    assertEquals(renewals(), 1);
    await nextTick.promise;
    assertEquals(renewals(), 2);
    await waitFor(
      () => timers.timeoutsArmed > armed,
      "the answered renewal to extend the lease",
    );
    assertEquals(lost, []);
  } finally {
    await subject.release();
  }
}

Deno.test("ServeLock: a renewal that never answers is abandoned at its deadline, so the next one is sent and the lease holds", async () => {
  await assertHungRenewalAbandoned(false);
});

Deno.test("ServeLock: a renewal whose client never sees the abort is still given up at its deadline, and the lease holds", async () => {
  await assertHungRenewalAbandoned(true);
});

Deno.test("ServeLock: every lock a long run takes closes the client it opened, so connections never pile up", async () => {
  resetServeLeasesForTesting();
  const serve = new FakeServe();
  serve.fence = 2;
  let made = 0;
  const cycles = 50;
  for (let i = 0; i < cycles; i++) {
    const subject = lock(serve, {
      root: ROOT,
      client: () => {
        made++;
        return serve;
      },
    });
    await subject.acquire();
    await subject.release();
  }
  assertEquals(made, cycles);
  assertEquals(serve.closed, cycles);
});

Deno.test("ServeLock.release: a release serve never answers is given up at its deadline, and the client is still closed", async () => {
  resetServeLeasesForTesting();
  const serve = new FakeServe();
  serve.hangingRelease = true;
  const subject = lock(serve);
  await subject.acquire();
  await subject.release();
  assertEquals(serve.closed, 1);
});

const IN_TEN_MINUTES = () => new Date(Date.now() + 600_000).toISOString();

Deno.test("ServeLock.acquire: another principal's explicit lease that outlasts the wait is refused after one ask, naming who holds it and until when", async () => {
  const serve = new FakeServe();
  serve.answers = ["held"];
  const until = IN_TEN_MINUTES();
  serve.heldReply = {
    holder: { principal: "user:boss", explicit: true, expiresAt: until },
  };
  const subject = lock(serve, { maxWaitMs: 60_000 });
  const error = await assertRejects(() => subject.acquire(), LockTimeoutError);
  assertEquals(serve.calls.length, 1);
  assertStringIncludes(error.message, "user:boss");
  assertStringIncludes(error.message, "explicit lease");
  assertStringIncludes(error.message, until);
  assertEquals(error.code, "lock_timeout");
});

Deno.test("ServeLock.acquire: this caller's explicit lease held from another checkout is refused at once too", async () => {
  const serve = new FakeServe();
  serve.answers = ["held"];
  serve.heldReply = {
    heldBy: "caller",
    holder: {
      principal: "user:m1",
      explicit: true,
      expiresAt: IN_TEN_MINUTES(),
    },
  };
  const subject = lock(serve, { maxWaitMs: 60_000 });
  await assertRejects(() => subject.acquire(), LockTimeoutError);
  assertEquals(serve.calls.length, 1);
});

Deno.test("ServeLock.acquire: a run lease that renews is waited out, whatever its expiry says", async () => {
  const serve = new FakeServe();
  serve.answers = ["held", "held", "acquired"];
  serve.heldReply = {
    holder: {
      principal: "user:boss",
      explicit: false,
      expiresAt: IN_TEN_MINUTES(),
    },
  };
  const subject = lock(serve, { maxWaitMs: 60_000 });
  await subject.acquire();
  await subject.release();
  assertEquals(
    serve.calls.filter((call) => call.startsWith("acquire")).length,
    3,
  );
});

Deno.test("ServeLock.acquire: each ask tells serve what is left of the whole wait", async () => {
  const serve = new FakeServe();
  const subject = lock(serve, { maxWaitMs: 60_000 });
  await subject.acquire();
  await subject.release();
  const budget = serve.budgets[0];
  assert(budget !== undefined && budget > 50_000 && budget <= 60_000);
});

/**
 * a serve whose answers the test holds back: `stall` names the lock keys whose
 * acquire, and the lease ids whose renewal, wait until `go` is called
 */
function stallingServe(stall: { acquire?: string; renew?: string }) {
  const answered: string[] = [];
  const remotePorts = new Set<number>();
  let go!: () => void;
  const released = new Promise<void>((resolve) => go = resolve);
  const lease = (leaseId: string, lockKey: string, ttlMs: number) => ({
    leaseId,
    lockKey,
    ttlMs,
    expiresAt: new Date(Date.now() + ttlMs).toISOString(),
    fence: 1,
  });
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    async (request, info) => {
      remotePorts.add((info.remoteAddr as Deno.NetAddr).port);
      const path = new URL(request.url).pathname;
      if (request.method === "POST" && path.endsWith("/locks")) {
        const body = await request.json() as {
          lockKey: string;
          ttlMs: number;
        };
        if (body.lockKey === stall.acquire) await released;
        answered.push(`acquire:${body.lockKey}`);
        return Response.json(
          lease(`lease-${body.lockKey}`, body.lockKey, body.ttlMs),
          { status: 201 },
        );
      }
      const leaseId = decodeURIComponent(path.split("/").pop() ?? "");
      if (request.method === "PUT") {
        const body = await request.json() as { ttlMs: number };
        if (leaseId === stall.renew) await released;
        answered.push(`renew:${leaseId}`);
        return Response.json(lease(leaseId, leaseId, body.ttlMs));
      }
      if (request.method === "DELETE") {
        answered.push(`release:${leaseId}`);
        return Response.json({ released: true });
      }
      return new Response("no", { status: 404 });
    },
  );
  return {
    origin: `http://127.0.0.1:${server.addr.port}`,
    answered,
    remotePorts,
    go: () => go(),
    close: async () => {
      go();
      await server.shutdown();
    },
  };
}

async function withLockBinding(
  origin: string,
  fn: (root: string) => Promise<void>,
): Promise<void> {
  const root = await Deno.makeTempDir({ prefix: "swamp-serve-lock-" });
  registerServeUpstream({
    root,
    target: ServeUpstreamTarget.create({ serverUrl: origin }),
    namespace: "_default",
    client: () => {
      throw new Error("a lock uses its own client");
    },
  });
  try {
    await fn(root);
  } finally {
    closeServeLockClients();
    resetServeUpstreamBindingsForTesting();
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
}

Deno.test("createServeLock: a lock waiting long at serve never holds up another lock's renewal on the shared client", async () => {
  const serve = stallingServe({ acquire: "a/.lock" });
  try {
    await withLockBinding(serve.origin, async (root) => {
      const b = createServeLock(root, {
        lockKey: "b/.lock",
        maxWaitMs: 5_000,
        ttlMs: 3_000,
      })!;
      await b.acquire();
      const a = createServeLock(root, {
        lockKey: "a/.lock",
        maxWaitMs: 5_000,
      })!;
      // handled at once: a lapse of b under load rejects a's acquire mid-wait
      const waiting = a.acquire().then(
        () => undefined,
        (error: unknown) => error,
      );
      await waitFor(
        () => serve.answered.includes("renew:lease-b/.lock"),
        "b's renewal answered while a waits",
      );
      assertEquals(serve.answered.includes("acquire:a/.lock"), false);
      serve.go();
      const failed = await waiting;
      if (failed !== undefined) throw failed;
      await a.release();
      await b.release();
    });
  } finally {
    await serve.close();
  }
});

Deno.test("createServeLock: a lock's stalled renewal never holds up another lock's renewal on the shared client", async () => {
  const serve = stallingServe({ renew: "lease-a/.lock" });
  try {
    await withLockBinding(serve.origin, async (root) => {
      const a = createServeLock(root, {
        lockKey: "a/.lock",
        maxWaitMs: 5_000,
        ttlMs: 3_000,
      })!;
      const b = createServeLock(root, {
        lockKey: "b/.lock",
        maxWaitMs: 5_000,
        ttlMs: 3_000,
      })!;
      await a.acquire();
      await b.acquire();
      await waitFor(
        () => serve.answered.includes("renew:lease-b/.lock"),
        "b's renewal answered while a's stalls",
      );
      assertEquals(serve.answered.includes("renew:lease-a/.lock"), false);
      serve.go();
      await a.release();
      await b.release();
    });
  } finally {
    await serve.close();
  }
});

Deno.test("createServeLock: a command's locks one after another reuse one kept connection", async () => {
  const serve = stallingServe({});
  try {
    await withLockBinding(serve.origin, async (root) => {
      for (const key of ["a/.lock", "b/.lock", "c/.lock"]) {
        const lock = createServeLock(root, { lockKey: key, maxWaitMs: 5_000 })!;
        await lock.acquire();
        await lock.release();
      }
      assertEquals(serve.remotePorts.size, 1);
    });
  } finally {
    await serve.close();
  }
});

Deno.test("ServeLock.release: a lease the closing commit ended is not released again, and the quieted hold never renews or lapses", async () => {
  resetServeLeasesForTesting();
  const serve = new FakeServe();
  serve.fence = 1;
  // a renewal answered after serve ended the lease reads as expired
  serve.renewal = "expired";
  const lost: Error[] = [];
  const subject = lock(serve, {
    ttlMs: 30,
    root: "/tmp/swamp-lock-release-test",
    onLost: (error) => lost.push(error),
  });
  try {
    await subject.acquire();
    const leaseId = subject.lease!.leaseId;
    assertEquals(await quietServeLeaseForRelease(leaseId), true);
    noteServeLeaseReleased(leaseId);
    const renewals = serve.calls.filter((call) => call.startsWith("renew"));
    // longer than the lease and its renewal interval
    await new Promise((resolve) => setTimeout(resolve, 80));
    assertEquals(
      serve.calls.filter((call) => call.startsWith("renew")),
      renewals,
      "no renewal once quieted",
    );
    await subject.release();
    assertEquals(lost, []);
    assertEquals(
      serve.calls.filter((call) => call.startsWith("release")),
      [],
      "serve already ended it",
    );
    assertEquals(serveLeaseReleasedByCommit(leaseId), false, "withdrawn");
  } finally {
    resetServeLeasesForTesting();
  }
});

Deno.test("ServeLock.release: a lease the closing commit did not end is released as before", async () => {
  resetServeLeasesForTesting();
  const serve = new FakeServe();
  const subject = lock(serve);
  try {
    await subject.acquire();
    const leaseId = subject.lease!.leaseId;
    assertEquals(await quietServeLeaseForRelease(leaseId), true);
    await subject.release();
    assertEquals(
      serve.calls.filter((call) => call.startsWith("release")),
      [`release ${leaseId}`],
    );
  } finally {
    resetServeLeasesForTesting();
  }
});

Deno.test("ServeLock: a hold quieted for a release serve did not make renews again", async () => {
  resetServeLeasesForTesting();
  const serve = new FakeServe();
  const subject = lock(serve, { ttlMs: 30 });
  try {
    await subject.acquire();
    const leaseId = subject.lease!.leaseId;
    await quietServeLeaseForRelease(leaseId);
    const quieted = serve.calls.filter((c) => c.startsWith("renew")).length;
    resumeServeLease(leaseId);
    await waitFor(
      () => serve.calls.filter((c) => c.startsWith("renew")).length > quieted,
      "a renewal after the resume",
    );
    await subject.release();
    assertEquals(
      serve.calls.filter((c) => c.startsWith("release")),
      [`release ${leaseId}`],
    );
  } finally {
    resetServeLeasesForTesting();
  }
});

/** a renewal held open until the test answers it */
class HeldRenewalServe extends FakeServe {
  #answer: ((lease: LockLease | undefined) => void) | undefined;

  override renewLock(
    leaseId: string,
    _ttlMs: number,
    _signal?: AbortSignal,
  ): Promise<LockLease | undefined> {
    this.calls.push(`renew ${leaseId}`);
    return new Promise((resolve) => this.#answer = resolve);
  }

  get renewalPending(): boolean {
    return this.#answer !== undefined;
  }

  /** serve does not hold the lease */
  answerExpired(): void {
    const answer = this.#answer;
    this.#answer = undefined;
    answer?.(undefined);
  }
}

/** quiets the hold while a renewal is in flight, which serve answers expired */
async function lapseWhileReleasing(
  serve: HeldRenewalServe,
  subject: ServeLock,
  lost: Error[],
): Promise<string> {
  await subject.acquire();
  const leaseId = subject.lease!.leaseId;
  await waitFor(() => serve.renewalPending, "a renewal in flight");
  const quieted = quietServeLeaseForRelease(leaseId);
  serve.answerExpired();
  assertEquals(await quieted, true);
  assertEquals(lost, [], "no lapse while the hold is releasing");
  return leaseId;
}

Deno.test("ServeLock: a lapse met while a quieted hold was releasing fires when the hold resumes, once", async () => {
  resetServeLeasesForTesting();
  const serve = new HeldRenewalServe();
  serve.fence = 1;
  const lost: Error[] = [];
  const subject = lock(serve, {
    // renews at a third of it, well before its deadline
    ttlMs: 3_000,
    root: ROOT,
    onLost: (error) => lost.push(error),
  });
  try {
    const leaseId = await lapseWhileReleasing(serve, subject, lost);
    resumeServeLease(leaseId);
    assertEquals(lost.length, 1);
    assertStringIncludes(lost[0].message, "serve no longer holds it");
    assertEquals(heldServeLeaseOf(ROOT, PARTITION), undefined);
    resumeServeLease(leaseId);
    settleServeLeaseUnreleased(leaseId);
    assertEquals(lost.length, 1, "onLost fires once");
    await subject.release();
  } finally {
    resetServeLeasesForTesting();
  }
});

Deno.test("ServeLock: a lapse met while releasing fires when the releasing commit settles without a release", async () => {
  resetServeLeasesForTesting();
  const serve = new HeldRenewalServe();
  serve.fence = 1;
  const lost: Error[] = [];
  const subject = lock(serve, {
    // renews at a third of it, well before its deadline
    ttlMs: 3_000,
    root: ROOT,
    onLost: (error) => lost.push(error),
  });
  try {
    const leaseId = await lapseWhileReleasing(serve, subject, lost);
    settleServeLeaseUnreleased(leaseId);
    assertEquals(lost.length, 1);
    settleServeLeaseUnreleased(leaseId);
    assertEquals(lost.length, 1, "onLost fires once");
    await subject.release();
  } finally {
    resetServeLeasesForTesting();
  }
});

Deno.test("ServeLock: a hold settled without a release does not renew, and its deadline lapses it", async () => {
  resetServeLeasesForTesting();
  const serve = new FakeServe();
  serve.fence = 1;
  const lost: Error[] = [];
  const subject = lock(serve, {
    ttlMs: 30,
    root: ROOT,
    onLost: (error) => lost.push(error),
  });
  try {
    await subject.acquire();
    const leaseId = subject.lease!.leaseId;
    await quietServeLeaseForRelease(leaseId);
    const renewals = serve.calls.filter((c) => c.startsWith("renew")).length;
    settleServeLeaseUnreleased(leaseId);
    await waitFor(() => lost.length > 0, "the lapse at the deadline");
    assertEquals(lost.length, 1);
    assertStringIncludes(lost[0].message, "could not be renewed in time");
    assertEquals(
      serve.calls.filter((c) => c.startsWith("renew")).length,
      renewals,
      "no renewal once settled",
    );
    await subject.release();
  } finally {
    clearServeUnreachableLatches();
    resetServeLeasesForTesting();
  }
});

Deno.test("ServeLock: a lapse met while the hold is released by the commit never fires", async () => {
  resetServeLeasesForTesting();
  const serve = new HeldRenewalServe();
  serve.fence = 1;
  const lost: Error[] = [];
  const subject = lock(serve, {
    // renews at a third of it, well before its deadline
    ttlMs: 3_000,
    root: ROOT,
    onLost: (error) => lost.push(error),
  });
  try {
    const leaseId = await lapseWhileReleasing(serve, subject, lost);
    noteServeLeaseReleased(leaseId);
    resumeServeLease(leaseId);
    settleServeLeaseUnreleased(leaseId);
    await subject.release();
    assertEquals(lost, []);
  } finally {
    resetServeLeasesForTesting();
  }
});

Deno.test("ServeLock.acquire: a copy too far behind catches up with the lock released, then takes it again, still bounded", async () => {
  const serve = new FakeServe();
  const bounds: (number | undefined)[] = [];
  const events: string[] = [];
  const subject = lock(serve, {
    onAcquired: (_delivered, maxCommits) => {
      bounds.push(maxCommits);
      events.push("under the lock");
      return bounds.length === 1
        ? Promise.reject(new LockCatchUpBehindError(751))
        : Promise.resolve();
    },
    catchUpOutside: () => {
      events.push("outside");
      return Promise.resolve();
    },
  });
  await subject.acquire();
  assertEquals(bounds, [LOCK_CATCH_UP_MAX_COMMITS, LOCK_CATCH_UP_MAX_COMMITS]);
  assertEquals(events, ["under the lock", "outside", "under the lock"]);
  assert(serve.calls.includes("release lease-1"));
  assertEquals(subject.lease?.leaseId, "lease-2");
  await subject.release();
});

Deno.test("ServeLock.acquire: a copy still behind after the bounded rounds catches up the rest under the lock and succeeds", async () => {
  const serve = new FakeServe();
  const bounds: (number | undefined)[] = [];
  let outside = 0;
  const subject = lock(serve, {
    onAcquired: (_delivered, maxCommits) => {
      bounds.push(maxCommits);
      return maxCommits === undefined
        ? Promise.resolve()
        : Promise.reject(new LockCatchUpBehindError(200));
    },
    catchUpOutside: () => {
      outside++;
      return Promise.resolve();
    },
  });
  await subject.acquire();
  assertEquals(outside, LOCK_CATCH_UP_ROUNDS);
  assertEquals(bounds, [
    ...Array(LOCK_CATCH_UP_ROUNDS).fill(LOCK_CATCH_UP_MAX_COMMITS),
    undefined,
  ]);
  assert(subject.lease !== undefined);
  await subject.release();
});

Deno.test("ServeLock.acquire: a copy that goes offline while catching up outside the lock takes the lock offline", async () => {
  resetServeLeasesForTesting();
  const serve = new FakeServe();
  const events: string[] = [];
  let offline = false;
  const subject = lock(serve, {
    root: ROOT,
    onAcquired: (_delivered, maxCommits) =>
      maxCommits !== undefined && !offline
        ? Promise.reject(new LockCatchUpBehindError(undefined))
        : Promise.resolve(),
    catchUpOutside: () => {
      offline = true;
      return Promise.resolve();
    },
    localLock: () => localLock(events),
    offline: () => offline ? { skewMs: WRITER_LEASE_CLOCK_SKEW_MS } : undefined,
  });
  await subject.acquire();
  assertEquals(
    serve.calls.filter((call) => call.startsWith("acquire")).length,
    1,
  );
  assertEquals(subject.lease, undefined);
  assertEquals(events, ["local acquire"]);
  await subject.release();
});

function liveExplicitLease(leaseId: string): ExplicitLease {
  return {
    leaseId,
    lockKey: KEY,
    fence: 21,
    holdMs: 3_600_000,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    floor: [],
  };
}

Deno.test("ServeLock.acquire: a catch-up under the lock that finds serve unreachable goes offline with a live explicit lease", async () => {
  resetServeLeasesForTesting();
  resetUnrenewedLeasesForTesting();
  const serve = new FakeServe();
  const events: string[] = [];
  const explicit = liveExplicitLease("0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a61");
  let offline = false;
  const subject = lock(serve, {
    root: ROOT,
    adopt: () => Promise.resolve(explicit),
    localLock: () => localLock(events),
    onAcquired: () =>
      offline ? Promise.resolve() : Promise.reject(
        new ServeUnreachableError(
          serve.baseUrl,
          "never",
          new Error("fetch failed"),
        ),
      ),
    onCatchUpUnreachable: () => {
      offline = true;
      return true;
    },
    offline: () => offline ? { skewMs: WRITER_LEASE_CLOCK_SKEW_MS } : undefined,
  });
  await subject.acquire();
  assert(offline);
  assertEquals(subject.lease?.leaseId, explicit.leaseId);
  assertEquals(heldServeLeaseOf(ROOT, PARTITION)?.leaseId, explicit.leaseId);
  await subject.release();
});

Deno.test("ServeLock.acquire: a catch-up under the lock that finds serve unreachable exits 75 without a live explicit lease", async () => {
  const cases: Array<[string, ExplicitLease | undefined]> = [
    ["no explicit lease", undefined],
    ["an ended explicit lease", {
      ...liveExplicitLease("0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a62"),
      expiresAt: new Date(Date.now() + WRITER_LEASE_CLOCK_SKEW_MS / 2)
        .toISOString(),
    }],
  ];
  for (const [name, explicit] of cases) {
    resetServeLeasesForTesting();
    resetUnrenewedLeasesForTesting();
    const serve = new FakeServe();
    let asked = 0;
    const subject = lock(serve, {
      root: ROOT,
      adopt: () => Promise.resolve(explicit),
      localLock: () => localLock([]),
      onAcquired: () =>
        Promise.reject(
          new ServeUnreachableError(
            serve.baseUrl,
            "never",
            new Error("fetch failed"),
          ),
        ),
      onUnreachable: () => true,
      onCatchUpUnreachable: () => {
        asked++;
        return true;
      },
      offline: () => undefined,
    });
    await assertRejects(
      () => subject.acquire(),
      ServeUnreachableError,
      undefined,
      name,
    );
    assertEquals(asked, 0, name);
    assertEquals(subject.lease, undefined, name);
  }
});

class FakeCommandLeases {
  readonly recorded: string[] = [];
  readonly forgotten: string[] = [];
  readonly asked: string[] = [];
  dead: string[] = [];

  record(lease: { leaseId: string }): Promise<void> {
    this.recorded.push(lease.leaseId);
    return Promise.resolve();
  }
  forget(leaseId: string): Promise<void> {
    this.forgotten.push(leaseId);
    return Promise.resolve();
  }
  deadOn(lockKey: string): Promise<readonly string[]> {
    this.asked.push(lockKey);
    return Promise.resolve(this.dead);
  }
}

Deno.test("ServeLock.acquire: a lease a dead command of this checkout held is released at serve before the lock is asked for", async () => {
  const serve = new FakeServe();
  const leases = new FakeCommandLeases();
  leases.dead = ["dead-lease"];
  const subject = lock(serve, { commandLeases: leases });
  await subject.acquire();
  assertEquals(serve.calls[0], "release dead-lease");
  assert(serve.calls[1].startsWith(`acquire ${KEY}`));
  assertEquals(leases.asked, [KEY]);
  assertEquals(leases.recorded, ["lease-1"]);
  assertEquals(leases.forgotten, ["dead-lease"]);
  await subject.release();
  assertEquals(leases.forgotten, ["dead-lease", "lease-1"]);
});

Deno.test("ServeLock.acquire: a dead command's lease serve will not release is left to its TTL, and the lock is still asked for", async () => {
  const serve = new FakeServe();
  serve.releaseError = new ServeUnreachableError(
    serve.baseUrl,
    "never",
    new Error("refused"),
  );
  const leases = new FakeCommandLeases();
  leases.dead = ["dead-lease"];
  const subject = lock(serve, { commandLeases: leases });
  await subject.acquire();
  assert(serve.calls.some((call) => call.startsWith("acquire")));
  assertEquals(leases.forgotten, []);
  serve.releaseError = undefined;
  await subject.release();
});

Deno.test("ServeLock.acquire: an adopted explicit lease is never recorded, and no dead lease is looked for", async () => {
  resetServeLeasesForTesting();
  const serve = new FakeServe();
  const leases = new FakeCommandLeases();
  leases.dead = ["dead-lease"];
  const subject = lock(serve, {
    root: ROOT,
    commandLeases: leases,
    adopt: () =>
      Promise.resolve(
        liveExplicitLease("0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a63"),
      ),
    localLock: () => localLock([]),
  });
  await subject.acquire();
  assertEquals(leases.asked, []);
  assertEquals(leases.recorded, []);
  await subject.release();
  assertEquals(leases.forgotten, []);
});

Deno.test("ServeLock.acquire: an acquire that fails for good lets what waited on its catch-up go on, and one that succeeds does not", async () => {
  const serve = new FakeServe();
  serve.answers = [
    new ServeUnreachableError(serve.baseUrl, "never", new Error("refused")),
  ];
  let gaveUp = 0;
  const failing = lock(serve, { onGiveUp: () => gaveUp++ });
  await assertRejects(() => failing.acquire(), ServeUnreachableError);
  assertEquals(gaveUp, 1);

  const fine = new FakeServe();
  const held = lock(fine, { onGiveUp: () => gaveUp++ });
  await held.acquire();
  await held.release();
  assertEquals(gaveUp, 1);
});

Deno.test("ServeLock: keeps renewing while a large stream of buffered events drains (swamp-club#5158)", async () => {
  resetServeLeasesForTesting();
  const serve = new FakeServe();
  serve.fence = 2;
  const lost: Error[] = [];
  const subject = lock(serve, {
    root: ROOT,
    ttlMs: 300,
    onLost: (error) => lost.push(error),
  });
  await subject.acquire();
  const renewals = () =>
    serve.calls.filter((call) => call.startsWith("renew")).length;
  try {
    const before = renewals();
    const queue = new AsyncQueue<number>();
    for (let i = 0; i < 50_000; i++) queue.push(i);
    queue.close();
    let renewedDuringDrain = 0;
    let busy = 0;
    for await (const item of queue) {
      // each event costs a little synchronous work, as a line's logging does
      for (let i = 0; i < 8_000; i++) busy += i % 7;
      if (item === 49_999) renewedDuringDrain = renewals() - before;
    }
    assert(busy > 0);
    assert(
      renewedDuringDrain >= 1,
      `renewals during the drain: ${renewedDuringDrain}`,
    );
    assertEquals(lost, []);
  } finally {
    await subject.release();
  }
});

/** each timeout waits until the test fires it by its delay */
class FiredTimers extends ManualTimers {
  readonly #timeouts = new Map<() => void, number>();

  override setTimeout(fn?: () => void, ms = 0): () => void {
    if (fn === undefined) return () => {};
    this.#timeouts.set(fn, ms);
    return () => this.#timeouts.delete(fn);
  }

  count(ms: number): number {
    return [...this.#timeouts.values()].filter((each) => each === ms).length;
  }

  fire(ms: number): void {
    for (const [fn, each] of [...this.#timeouts]) {
      if (each !== ms) continue;
      this.#timeouts.delete(fn);
      fn();
    }
  }
}

const RETRY_MS = 500;
const renewals = (serve: FakeServe) =>
  serve.calls.filter((call) => call.startsWith("renew")).length;

Deno.test("ServeLock: a renewal that failed is sent again soon, not at the next interval, until serve answers", async () => {
  resetServeLeasesForTesting();
  const serve = new FakeServe();
  serve.fence = 1;
  const timers = new FiredTimers();
  const lost: Error[] = [];
  const subject = lock(serve, {
    root: ROOT,
    timers,
    onLost: (error) => lost.push(error),
  });
  await subject.acquire();
  try {
    for (
      const failure of [
        new ServeUnreachableError(serve.baseUrl, "never", new Error("refused")),
        new ServeNotLeaderError(undefined),
        new ServeUpstreamError(502, "bad_gateway", "no backend"),
      ]
    ) {
      const before = renewals(serve);
      serve.renewal = failure;
      if (timers.count(RETRY_MS) === 0) timers.fireIntervals();
      else timers.fire(RETRY_MS);
      await waitFor(() => timers.count(RETRY_MS) === 1, failure.name);
      assertEquals(renewals(serve), before + 1);
    }
    serve.renewal = "renew";
    timers.fire(RETRY_MS);
    await waitFor(() => renewals(serve) === 4, "the renewal answered");
    await waitFor(() => serve.renewalsAnswered === 4, "settled");
    assertEquals(timers.count(RETRY_MS), 0);
    assertEquals(lost, []);
  } finally {
    await subject.release();
  }
});

Deno.test("ServeLock: a lease serve ended or refused is not asked for again", async () => {
  for (
    const renewal of [
      "expired" as const,
      new ServeUpstreamError(403, "forbidden", "no"),
    ]
  ) {
    resetServeLeasesForTesting();
    const serve = new FakeServe();
    serve.fence = 1;
    serve.renewal = renewal;
    const timers = new FiredTimers();
    const lost: Error[] = [];
    const subject = lock(serve, {
      root: ROOT,
      timers,
      onLost: (error) => lost.push(error),
    });
    await subject.acquire();
    timers.fireIntervals();
    await waitFor(() => lost.length === 1, "the lapse");
    assertEquals(timers.count(RETRY_MS), 0);
    await subject.release();
  }
});

Deno.test("ServeLock.release: cancels a renewal waiting to be sent again", async () => {
  const serve = new FakeServe();
  serve.renewal = new ServeNotLeaderError(undefined);
  const timers = new FiredTimers();
  const subject = lock(serve, { timers });
  await subject.acquire();
  timers.fireIntervals();
  await waitFor(() => timers.count(RETRY_MS) === 1, "the retry armed");
  await subject.release();
  assertEquals(timers.count(RETRY_MS), 0);
});

Deno.test("ServeLock.release: a release no leader answered yet is sent again, and only then is its record forgotten", async () => {
  clearServeUnreachableLatches();
  const serve = new FakeServe();
  const leases = new FakeCommandLeases();
  const subject = lock(serve, { commandLeases: leases });
  await subject.acquire();
  serve.releaseError = new ServeNotLeaderError(undefined);
  const releasing = subject.release();
  await waitFor(
    () => serve.calls.includes("release lease-1"),
    "the first release",
  );
  assertEquals(leases.forgotten, []);
  serve.releaseError = undefined;
  await releasing;
  assertEquals(
    serve.calls.filter((call) => call === "release lease-1").length,
    2,
  );
  assertEquals(leases.forgotten, ["lease-1"]);
});

Deno.test("ServeLock.release: a release serve refused, or one with serve latched unreachable, is sent once and its record kept", async () => {
  for (
    const [failure, latched] of [
      [new ServeUpstreamError(403, "forbidden", "no"), false],
      [new ServeNotLeaderError(undefined), true],
    ] as const
  ) {
    clearServeUnreachableLatches();
    const serve = new FakeServe();
    const leases = new FakeCommandLeases();
    const subject = lock(serve, { commandLeases: leases });
    await subject.acquire();
    if (latched) latchServeUnreachable(serve.baseUrl, new Error("refused"));
    serve.releaseError = failure;
    await subject.release();
    assertEquals(
      serve.calls.filter((call) => call.startsWith("release")).length,
      1,
    );
    assertEquals(leases.forgotten, []);
    clearServeUnreachableLatches();
  }
});

Deno.test("ServeLock.release: all of a command's locks share one limit on sending releases again", async () => {
  clearServeUnreachableLatches();
  const serve = new FakeServe();
  let now = 0;
  const locks = [0, 1, 2].map(() => lock(serve, { monotonic: () => now }));
  for (const each of locks) await each.acquire();
  serve.releaseError = new ServeNotLeaderError(undefined);
  const first = locks[0].release();
  await waitFor(
    () => serve.calls.some((call) => call.startsWith("release")),
    "the first release",
  );
  now = 5_000;
  await first;
  const sent = () =>
    serve.calls.filter((call) => call.startsWith("release")).length;
  const before = sent();
  await locks[1].release();
  await locks[2].release();
  assertEquals(sent(), before + 2);
  clearServeUnreachableLatches();
});
