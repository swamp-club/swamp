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
import type {
  CommandLeaseTtlRecord,
  CommandLeaseTtlStore,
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
  /** how long its TTL record takes to land */
  readonly writeMs: number;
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
        ttlMs: fc.integer({ min: MIN_TTL_MS, max: MAX_TTL_MS }),
        renew: fc.boolean(),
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
  readonly #clock: { now: number; writeMs: number };

  constructor(clock: { now: number; writeMs: number }) {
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

Deno.test("takeover grace: no leader grants a key while a lease an earlier leader granted on it could be held", async () => {
  await fc.assert(
    fc.asyncProperty(scenarioArb, async ({ terms, requests }) => {
      const clock = { now: 0, writeMs: 0 };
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
          if ("lead" in event) {
            clock.now = event.at;
            await nodes[event.lead].adopt({ takeover: event.lead > 0 });
            continue;
          }
          const { request } = event;
          const node = nodes[request.term];
          clock.now = Math.max(event.at, busyUntil[request.term]);
          // a follower forwards, and a leader whose lease lapsed refuses
          if (
            clock.now < leadAt[request.term] ||
            clock.now >= leaseEnd[request.term]
          ) continue;
          if (request.retake && fenceOf[request.term] % 10 < 9) {
            fenceOf[request.term]++;
          }
          clock.writeMs = request.writeMs;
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
            if (typeof view === "object") {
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
    { numRuns: 1_000 },
  );
});
