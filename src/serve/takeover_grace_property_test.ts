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

import { assert } from "@std/assert";
import fc from "fast-check";
import {
  DatastoreLockLeases,
  lockKeyOf,
  type LockTarget,
  type TryLock,
} from "./datastore_locks.ts";
import {
  ControlPlaneCommandLeaseTtlStore,
  ControlPlaneLeaseStore,
} from "../infrastructure/datastore_v3/control_plane_lease_store.ts";
import {
  type CommandLeaseTtlRecord,
  type CommandLeaseTtlStore,
  SWAMP_COMMAND_LEASE_TTL_MS,
} from "../domain/datastore_v3/takeover_grace.ts";

const MIN_TTL_MS = 5_000;
const MAX_TTL_MS = 120_000;
const PRINCIPAL = "user:alice";

const TARGETS: readonly LockTarget[] = [
  {
    kind: "model",
    modelType: "aws/ec2",
    modelId: "0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a01",
  },
  { kind: "workflow-run", runId: "0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a02" },
];

interface Term {
  readonly gapMs: number;
  readonly lengthMs: number;
  /** a leader from before command lease TTLs were recorded */
  readonly unrecording: boolean;
}

interface Request {
  readonly term: number;
  /** from its term's lead; past the term's lease it reaches a deposed leader */
  readonly afterLeadMs: number;
  readonly key: number;
  readonly ttlMs: number;
  readonly renew: boolean;
  /** its holder ends it, which may lower its leader's record */
  readonly release: boolean;
  readonly writeMs: number;
  readonly writeFails: boolean;
  /** a renewal whose reply never reached its holder */
  readonly replyLost: boolean;
  /** its node's lease was retaken in place first: the fence moves, no adopt */
  readonly retake: boolean;
}

const termArb: fc.Arbitrary<Term> = fc.record({
  gapMs: fc.oneof(
    fc.integer({ min: 0, max: 2_000 }),
    fc.integer({ min: 0, max: 40_000 }),
  ),
  lengthMs: fc.oneof(
    fc.integer({ min: 0, max: 5_000 }),
    fc.integer({ min: 0, max: 60_000 }),
  ),
  unrecording: fc.boolean().chain((b) => b ? fc.boolean() : fc.constant(false)),
});

const scenarioArb = fc.array(termArb, { minLength: 2, maxLength: 4 }).chain((
  terms,
) =>
  fc.record({
    terms: fc.constant(terms),
    requests: fc.array<Request>(
      fc.record({
        term: fc.integer({ min: 0, max: terms.length - 1 }),
        afterLeadMs: fc.integer({ min: 0, max: 70_000 }),
        key: fc.integer({ min: 0, max: TARGETS.length - 1 }),
        ttlMs: fc.oneof(
          fc.constantFrom(SWAMP_COMMAND_LEASE_TTL_MS, 30_000),
          fc.integer({ min: MIN_TTL_MS, max: MAX_TTL_MS }),
        ),
        renew: fc.boolean(),
        release: fc.integer({ min: 0, max: 2 }).map((n) => n === 0),
        writeFails: fc.integer({ min: 0, max: 5 }).map((n) => n === 0),
        replyLost: fc.integer({ min: 0, max: 3 }).map((n) => n === 0),
        retake: fc.integer({ min: 0, max: 4 }).map((n) => n === 0),
        writeMs: fc.oneof(
          fc.constant(0),
          fc.integer({ min: 0, max: 30_000 }),
        ),
      }),
      { minLength: 4, maxLength: 30 },
    ),
  })
);

/**
 * The control plane all leaders share, with a write landing writeMs after it
 * starts: a read sees only what landed by the reader's time.
 */
class SharedRecords implements CommandLeaseTtlStore {
  readonly #writes: {
    record: CommandLeaseTtlRecord;
    landedAt: number;
  }[] = [];
  readonly #served = new Map<number, number>();
  readonly #clock: { now: number; writeMs: number; writeFails: boolean };

  constructor(clock: { now: number; writeMs: number; writeFails: boolean }) {
    this.#clock = clock;
  }

  served(leaderFence: number): void {
    if (!this.#served.has(leaderFence)) {
      this.#served.set(leaderFence, this.#clock.now);
    }
  }

  earlierTerms(leaderFence: number) {
    const now = this.#clock.now;
    const latest = new Map<number, CommandLeaseTtlRecord>();
    for (const write of this.#writes) {
      const fence = write.record.leaderFence;
      if (write.landedAt <= now && fence <= leaderFence) {
        latest.set(fence, write.record);
      }
    }
    const unrecorded = [...this.#served].filter(([fence, at]) =>
      at <= now && fence <= leaderFence && !latest.has(fence)
    ).map(([fence]) => fence);
    return Promise.resolve({ records: [...latest.values()], unrecorded });
  }

  record(record: CommandLeaseTtlRecord): Promise<void> {
    this.#clock.now += this.#clock.writeMs;
    if (this.#clock.writeFails) {
      return Promise.reject(new Error("control plane unreachable"));
    }
    this.#writes.push({ record, landedAt: this.#clock.now });
    return Promise.resolve();
  }

  removeBelow(leaderFence: number): Promise<void> {
    const now = this.#clock.now;
    for (let i = this.#writes.length - 1; i >= 0; i--) {
      const write = this.#writes[i];
      if (write.record.leaderFence < leaderFence && write.landedAt <= now) {
        this.#writes.splice(i, 1);
      }
    }
    return Promise.resolve();
  }
}

const ask = (
  term: number,
  afterLeadMs: number,
  key: number,
  ttlMs: number,
  release = false,
  renew = false,
): Request => ({
  term,
  afterLeadMs,
  key,
  ttlMs,
  renew,
  release,
  writeMs: 0,
  writeFails: false,
  retake: false,
  replyLost: false,
});

// a 60 s lease renewed to 10 s whose holder never saw the reply, while
// another lease ends: the record must still cover the 60 s the holder counts on
const SHORTENED_REPLY_LOST = {
  terms: [
    { gapMs: 0, lengthMs: 5_000, unrecording: false },
    { gapMs: 0, lengthMs: 60_000, unrecording: false },
  ],
  requests: [
    ask(0, 0, 0, 60_000),
    {
      ...ask(0, 100, 0, SWAMP_COMMAND_LEASE_TTL_MS, false, true),
      replyLost: true,
    },
    ask(0, 200, 1, SWAMP_COMMAND_LEASE_TTL_MS),
    ask(0, 300, 1, SWAMP_COMMAND_LEASE_TTL_MS, true),
    ask(1, 15_000, 0, SWAMP_COMMAND_LEASE_TTL_MS),
  ],
};

// a 30 s lease expires unrenewed while another is live: its expiry lowers the
// record no further than the live one
const EXPIRED_BESIDE_A_LIVE_LEASE = {
  terms: [
    { gapMs: 0, lengthMs: 40_000, unrecording: false },
    { gapMs: 0, lengthMs: 60_000, unrecording: false },
  ],
  requests: [
    ask(0, 0, 0, 30_000),
    ask(0, 15_000, 1, 60_000),
    ask(0, 35_000, 0, SWAMP_COMMAND_LEASE_TTL_MS),
    ask(1, 15_000, 1, SWAMP_COMMAND_LEASE_TTL_MS),
  ],
};

// a 30 s lease outlives the takeover while another lease ends: the record
// must not drop below the live one, or the successor grants over it
const LOWERED_UNDER_A_LIVE_LEASE = {
  terms: [
    { gapMs: 0, lengthMs: 5_000, unrecording: false },
    { gapMs: 0, lengthMs: 60_000, unrecording: false },
  ],
  requests: [
    ask(0, 0, 0, 30_000),
    ask(0, 100, 1, SWAMP_COMMAND_LEASE_TTL_MS),
    ask(0, 200, 1, SWAMP_COMMAND_LEASE_TTL_MS, true),
    ask(1, 15_000, 0, SWAMP_COMMAND_LEASE_TTL_MS),
  ],
};

/** each node's own locks: nothing across nodes stops two granting one key */
function nodeLocks(): (target: LockTarget) => Promise<TryLock> {
  const held = new Set<string>();
  return (target) => {
    const key = lockKeyOf(target);
    let mine = false;
    return Promise.resolve({
      tryAcquire: () => {
        if (held.has(key)) return Promise.resolve(false);
        held.add(key);
        mine = true;
        return Promise.resolve(true);
      },
      release: () => {
        if (mine) held.delete(key);
        mine = false;
        return Promise.resolve();
      },
    });
  };
}

interface Granted {
  readonly term: number;
  readonly key: number;
  readonly leaseId: string;
  readonly from: number;
  until: number;
}

Deno.test("takeover grace: no leader grants a key while a lease an earlier leader granted on it could be held, its record lowered or not", async () => {
  await fc.assert(
    fc.asyncProperty(scenarioArb, async ({ terms, requests }) => {
      const clock = { now: 0, writeMs: 0, writeFails: false };
      const shared = new SharedRecords(clock);
      const leadAt: number[] = [];
      const leaseEnd: number[] = [];
      let at = 0;
      for (const term of terms) {
        leadAt.push(at);
        leaseEnd.push(at + term.lengthMs);
        at += term.lengthMs + term.gapMs;
      }
      // each term's fences sit above every earlier term's, retakes included
      const fenceOf = terms.map((_, i) => 10 * (i + 1));
      const nodes = terms.map((term, i) =>
        new DatastoreLockLeases({
          createLock: nodeLocks(),
          now: () => clock.now,
          minTtlMs: MIN_TTL_MS,
          maxTtlMs: MAX_TTL_MS,
          retryIntervalMs: 5,
          persistence: {
            store: {
              save: () => Promise.resolve(),
              remove: () => Promise.resolve(),
              adopt: (fence) => {
                shared.served(fence);
                return Promise.resolve([]);
              },
            },
            leaderFence: () => fenceOf[i],
            skewMs: 0,
          },
          ...(term.unrecording ? {} : {
            takeoverGrace: {
              store: shared,
              leads: () => clock.now < leaseEnd[i],
              address: `https://serve-${i}:9090`,
            },
          }),
        })
      );
      const events = [
        ...terms.map((_, i) => ({ at: leadAt[i], lead: i })),
        ...requests.map((request) => ({
          at: leadAt[request.term] + request.afterLeadMs,
          request,
        })),
      ].sort((a, b) =>
        a.at - b.at || ("lead" in a ? 0 : 1) - ("lead" in b ? 0 : 1)
      );
      const granted: Granted[] = [];
      // a node answers one request at a time, so a slow write delays its next
      // request but not another node's take
      const busyUntil = terms.map(() => 0);
      try {
        for (const event of events) {
          clock.writeMs = 0;
          clock.writeFails = false;
          if ("lead" in event) {
            clock.now = event.at;
            await nodes[event.lead].adopt({ takeover: event.lead > 0 });
            continue;
          }
          const { request } = event;
          const node = nodes[request.term];
          clock.now = Math.max(event.at, busyUntil[request.term]);
          clock.writeMs = request.writeMs;
          clock.writeFails = request.writeFails;
          // leases end at their expiry on every node, deposed ones too, as
          // their timers would
          for (const each of nodes) await each.expireDueForTesting();
          // a release reaches a deposed leader too, and its lowering may land
          // after a successor read the record
          if (request.release && clock.now >= leadAt[request.term]) {
            const lease = granted.findLast((g) =>
              g.term === request.term && g.key === request.key
            );
            if (lease === undefined || clock.now >= lease.until) continue;
            const releasedAt = clock.now;
            if (await node.release(PRINCIPAL, lease.leaseId)) {
              lease.until = releasedAt;
            }
            busyUntil[request.term] = clock.now;
            continue;
          }
          // a follower forwards, and a leader whose lease lapsed refuses
          if (
            clock.now < leadAt[request.term] ||
            clock.now >= leaseEnd[request.term]
          ) continue;
          if (request.retake && fenceOf[request.term] % 10 < 9) {
            fenceOf[request.term]++;
          }
          if (request.renew) {
            const lease = granted.findLast((g) =>
              g.term === request.term && g.key === request.key
            );
            if (lease === undefined || clock.now >= lease.until) continue;
            const view = await node.renew(
              PRINCIPAL,
              lease.leaseId,
              request.ttlMs,
            );
            busyUntil[request.term] = clock.now;
            if (typeof view === "object" && !request.replyLost) {
              lease.until = Date.parse(view.expiresAt);
            }
            continue;
          }
          if (node.takeoverGraceRemainingMs() > 0) continue;
          const outcome = await node.acquire({
            principal: PRINCIPAL,
            target: TARGETS[request.key],
            ttlMs: request.ttlMs,
            waitMs: 0,
            signal: new AbortController().signal,
          });
          busyUntil[request.term] = clock.now;
          if (outcome.kind !== "acquired") continue;
          granted.push({
            term: request.term,
            key: request.key,
            leaseId: outcome.lease.leaseId,
            from: clock.now,
            until: Date.parse(outcome.lease.expiresAt),
          });
        }
      } finally {
        await Promise.all(nodes.map((node) => node.dispose()));
      }
      for (const later of granted) {
        if (terms[later.term].unrecording) continue;
        for (const earlier of granted) {
          if (earlier.term >= later.term || earlier.key !== later.key) {
            continue;
          }
          assert(
            later.from >= earlier.until,
            `term ${later.term} granted key ${later.key} at ${later.from} while term ${earlier.term}'s lease could be held until ${earlier.until}`,
          );
        }
      }
    }),
    {
      numRuns: 1_000,
      examples: [
        [LOWERED_UNDER_A_LIVE_LEASE],
        [SHORTENED_REPLY_LOST],
        [EXPIRED_BESIDE_A_LIVE_LEASE],
      ],
    },
  );
});

type Step =
  | { readonly kind: "acquire"; readonly key: number; readonly ttlMs: number }
  | {
    readonly kind: "renew";
    readonly key: number;
    readonly ttlMs: number;
    /** its reply never reached the holder */
    readonly replyLost: boolean;
  }
  | { readonly kind: "release"; readonly key: number }
  | { readonly kind: "wait"; readonly ms: number }
  /** the next leader takes over, after a clean stop or a crash */
  | { readonly kind: "lead"; readonly clean: boolean; readonly gapMs: number };

const keyArb = fc.integer({ min: 0, max: TARGETS.length - 1 });
const ttlArb = fc.oneof(
  fc.constant(SWAMP_COMMAND_LEASE_TTL_MS),
  fc.integer({ min: MIN_TTL_MS, max: MAX_TTL_MS }),
);
const stepArb: fc.Arbitrary<Step> = fc.oneof(
  fc.record({
    kind: fc.constant("acquire" as const),
    key: keyArb,
    ttlMs: ttlArb,
  }),
  fc.record({
    kind: fc.constant("renew" as const),
    key: keyArb,
    ttlMs: ttlArb,
    replyLost: fc.boolean(),
  }),
  fc.record({ kind: fc.constant("release" as const), key: keyArb }),
  fc.record({
    kind: fc.constant("wait" as const),
    ms: fc.integer({ min: 0, max: 20_000 }),
  }),
  fc.record({
    kind: fc.constant("lead" as const),
    clean: fc.boolean(),
    gapMs: fc.integer({ min: 0, max: 15_000 }),
  }),
);

function memoryRecords() {
  const records = new Map<string, Uint8Array>();
  return {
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

Deno.test("command lease handover: over any run of clean stops and crashes, no key is granted while its holder counts on it, and a clean stop loses no live lease", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(stepArb, { minLength: 4, maxLength: 30 }),
      async (steps) => {
        const clock = { now: 1_000_000 };
        const shared = memoryRecords();
        const nodes: DatastoreLockLeases[] = [];
        const crashed = new Set<number>();
        const lead = async () => {
          const at = nodes.length;
          const store = new ControlPlaneLeaseStore(shared);
          const node = new DatastoreLockLeases({
            createLock: nodeLocks(),
            now: () => clock.now,
            minTtlMs: MIN_TTL_MS,
            maxTtlMs: MAX_TTL_MS,
            retryIntervalMs: 5,
            persistence: {
              store,
              leaderFence: () => at + 1,
              handover: { store, leads: () => !crashed.has(at) },
            },
            takeoverGrace: {
              store: new ControlPlaneCommandLeaseTtlStore(shared),
              leads: () => !crashed.has(at),
              address: `https://serve-${at}:9090`,
            },
          });
          nodes.push(node);
          await node.adopt({ takeover: at > 0 });
          assert(!node.adopting, "adopted at once");
        };
        /** what each key's holder counts on, by the replies it got */
        const holders = new Map<
          number,
          { leaseId: string; until: number; mayBeLost: boolean }
        >();
        await lead();
        try {
          for (const step of steps) {
            const node = nodes[nodes.length - 1];
            if (step.kind === "wait") {
              clock.now += step.ms;
              await node.expireDueForTesting();
              continue;
            }
            if (step.kind === "lead") {
              if (step.clean) await node.dispose();
              else crashed.add(nodes.length - 1);
              clock.now += step.gapMs;
              await lead();
              if (!step.clean) {
                for (const held of holders.values()) held.mayBeLost = true;
              }
              continue;
            }
            const held = holders.get(step.key);
            if (step.kind === "acquire") {
              if (node.takeoverGraceRemainingMs() > 0) continue;
              const outcome = await node.acquire({
                principal: PRINCIPAL,
                target: TARGETS[step.key],
                ttlMs: step.ttlMs,
                waitMs: 0,
                signal: new AbortController().signal,
                fenced: () =>
                  Promise.resolve({ leaseFence: undefined, names: [] }),
              });
              if (outcome.kind !== "acquired") continue;
              assert(
                held === undefined || clock.now >= held.until,
                `key ${step.key} granted at ${clock.now}, held until ${held?.until}`,
              );
              holders.set(step.key, {
                leaseId: outcome.lease.leaseId,
                until: clock.now + step.ttlMs,
                mayBeLost: false,
              });
              continue;
            }
            if (held === undefined) continue;
            if (step.kind === "release") {
              await node.release(PRINCIPAL, held.leaseId);
              holders.delete(step.key);
              continue;
            }
            const live = clock.now < held.until;
            const view = await node.renew(PRINCIPAL, held.leaseId, step.ttlMs);
            if (typeof view === "object") {
              if (!step.replyLost) held.until = clock.now + step.ttlMs;
            } else {
              assert(
                !live || held.mayBeLost,
                `key ${step.key}'s live lease was lost over a clean stop`,
              );
              holders.delete(step.key);
            }
          }
        } finally {
          await Promise.all(nodes.map((node) => node.dispose()));
        }
      },
    ),
    { numRuns: 1_000 },
  );
});
