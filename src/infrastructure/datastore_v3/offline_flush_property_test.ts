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

import { CommitNotTriedError } from "./commit_log_unit_of_work.ts";
import { assertEquals } from "@std/assert";
import fc from "fast-check";
import type { Commit } from "../../domain/datastore_v3/commit.ts";
import type {
  OutboxEntry,
  OutboxEntryState,
} from "../../domain/datastore_v3/commit_outbox.ts";
import { Partition } from "../../domain/datastore_v3/partition.ts";
import {
  encodeMetadata,
  fixtureChanges,
  fixtureCommit,
  FixtureHistory,
  metadata,
  saveOps,
  toOps,
} from "../../domain/datastore_v3/offline_rebase_test_helpers.ts";
import {
  carryOfLanded,
  EMPTY_REBASE_CARRY,
  mergeRebaseCarry,
  type OfflineRebaseCarry,
} from "../../domain/datastore_v3/offline_rebase.ts";
import type { DataMetadata } from "../../domain/data/data_metadata.ts";
import type { Op } from "../../domain/datastore_v3/op.ts";
import { initializeLogging } from "../logging/logger.ts";
import { flushOfflineEntries, type OfflineFlushPort } from "./offline_flush.ts";
import {
  ChunkNotCachedError,
  ServeCommitMayLandError,
  ServeCommitRefusedError,
  ServeTxnIdReusedError,
  ServeUnreachableError,
} from "./serve_upstream_errors.ts";
import { CommitRejectedError } from "../../domain/datastore_v3/partition.ts";
import { COMPACTED_TXN_RETENTION_MS } from "../../domain/datastore_v3/commit_outbox.ts";

await initializeLogging({});

type Answer =
  | "land"
  | "unreachable"
  | "forbidden"
  | "content"
  | "uncached"
  | "landed-before"
  | "other-holds";

type ServeRead = "read" | "flaky" | "behind" | "compacted";

const reused = (landedSeq: number) =>
  new ServeTxnIdReusedError("Transaction already landed", landedSeq);

type Step =
  | { readonly kind: "offline"; readonly minute: number }
  | { readonly kind: "online"; readonly minute: number }
  | { readonly kind: "flush"; readonly answers: readonly Answer[] };

class Model implements OfflineFlushPort {
  readonly history = new FixtureHistory();
  readonly commits: Commit[] = [];
  readonly outbox = new Map<string, OutboxEntry>();
  readonly own = new Set<string>();
  answers: Answer[] = [];
  serveRead: ServeRead = "read";
  readonly othersHold = new Set<string>();
  readonly failedReads = new Set<string>();

  serveCommitOf(
    _namespace: string,
    _partition: unknown,
    txnId: string,
  ): Promise<Commit | { compactedThrough: number } | undefined> {
    const first = !this.failedReads.has(txnId);
    this.failedReads.add(txnId);
    if (this.serveRead === "flaky" && first) {
      return Promise.reject(new Error("serve timed out"));
    }
    // serve's head stops short of it until its replication catches up
    if (this.serveRead === "behind" && first) return Promise.resolve(undefined);
    if (this.serveRead === "compacted" && !this.othersHold.has(txnId)) {
      return Promise.resolve({ compactedThrough: Number.MAX_SAFE_INTEGER });
    }
    return Promise.resolve(
      this.commits.find((commit) => commit.txnId === txnId),
    );
  }

  catchUpPartition(): Promise<void> {
    return Promise.resolve();
  }
  partitionState(): Promise<Partition> {
    const partition = this.history.partition;
    return Promise.resolve(
      Partition.restore(partition.key, partition.snapshot(), () => false),
    );
  }
  partitionCommits(): Promise<readonly Commit[]> {
    return Promise.resolve(this.commits);
  }
  head(): Promise<number> {
    return Promise.resolve(this.history.partition.seq);
  }
  async send(commit: Commit): Promise<unknown> {
    // serve refuses a txnId it already holds, as it does
    const held = this.commits.find((landed) => landed.txnId === commit.txnId);
    if (held !== undefined) throw reused(held.seq);
    const answer = this.answers.shift() ?? "land";
    switch (answer) {
      case "landed-before":
        this.land(commit);
        throw reused(this.history.partition.seq);
      case "other-holds":
        this.land(fixtureCommit({
          seq: this.history.partition.seq + 1,
          txnId: commit.txnId,
          fence: 1,
          ops: await saveOps({
            name: "other",
            version: (this.history.partition.versions("other").at(-1) ?? 0) +
              1,
          }),
        }));
        this.othersHold.add(commit.txnId);
        throw reused(this.history.partition.seq);
      case "unreachable":
        return Promise.reject(
          new ServeUnreachableError("https://serve.test", "never", new Error()),
        );
      case "forbidden":
        return Promise.reject(
          new ServeCommitRefusedError("forbidden", "forbidden", 0, "no grant"),
        );
      case "content":
        return Promise.reject(
          new ServeCommitRefusedError(
            "forbidden",
            "content-refused",
            0,
            "refused",
          ),
        );
      case "uncached":
        return Promise.reject(new ChunkNotCachedError("abc", "p"));
      case "land":
        this.land(commit);
        return undefined;
    }
  }
  encodeMetadata = encodeMetadata;
  storeChunks(): never {
    throw new Error("the fixtures inline everything");
  }
  mark(
    keys: readonly { txnId: string }[],
    state: OutboxEntryState,
  ): Promise<void> {
    for (const key of keys) {
      const entry = this.outbox.get(key.txnId)!;
      this.outbox.set(key.txnId, { ...entry, state });
    }
    return Promise.resolve();
  }
  settle(keys: readonly { txnId: string }[]): Promise<void> {
    for (const key of keys) this.outbox.delete(key.txnId);
    return Promise.resolve();
  }
  carry: OfflineRebaseCarry = EMPTY_REBASE_CARRY;
  recordOwnLanded(
    key: { txnId: string },
    _at: number,
    carry?: OfflineRebaseCarry,
  ): Promise<void> {
    this.own.add(key.txnId);
    if (carry !== undefined) this.carry = mergeRebaseCarry(this.carry, carry);
    return Promise.resolve();
  }
  landedCarry(): Promise<OfflineRebaseCarry> {
    return Promise.resolve(this.carry);
  }
  ownLanded(): Promise<ReadonlySet<string>> {
    return Promise.resolve(new Set(this.own));
  }

  land(commit: Commit): void {
    this.history.append(commit);
    this.commits.push(commit);
  }

  highWater(): number {
    let high = this.history.partition.highWater("out");
    for (const entry of this.outbox.values()) {
      for (const op of entry.commit.ops) {
        if (op.kind === "data-version") {
          high = Math.max(high, op.metadata.version);
        }
      }
    }
    return high;
  }

  queued(): OutboxEntry[] {
    return [...this.outbox.values()].filter((entry) =>
      entry.state === "offline"
    );
  }
}

/** takes batches as serve does: in order, stopping at the first refusal */
class BatchingModel extends Model {
  async sendBatch(
    sends: readonly { readonly commit: Commit }[],
  ): Promise<readonly PromiseSettledResult<unknown>[]> {
    const results: PromiseSettledResult<unknown>[] = [];
    let refused = false;
    for (const { commit } of sends) {
      if (refused) {
        results.push({
          status: "rejected",
          reason: new CommitNotTriedError(commit.partition.toString()),
        });
        continue;
      }
      try {
        await this.send(commit);
        results.push({ status: "fulfilled", value: undefined });
      } catch (error) {
        refused = true;
        results.push({ status: "rejected", reason: error });
      }
    }
    return results;
  }
}

const minuteAt = (minute: number) =>
  new Date(Date.parse("2026-10-30T09:00:00.000Z") + minute * 60_000)
    .toISOString();

const answer = fc.constantFrom<Answer>(
  "land",
  "land",
  "land",
  "unreachable",
  "forbidden",
  "content",
  "uncached",
  "landed-before",
  "other-holds",
);
const serveRead = fc.constantFrom<ServeRead>(
  "read",
  "flaky",
  "behind",
  "compacted",
);
const step: fc.Arbitrary<Step> = fc.oneof(
  fc.record({
    kind: fc.constant("offline" as const),
    minute: fc.integer({ min: 0, max: 30 }),
  }),
  fc.record({
    kind: fc.constant("online" as const),
    minute: fc.integer({ min: 0, max: 30 }),
  }),
  fc.record({
    kind: fc.constant("flush" as const),
    answers: fc.array(answer, { maxLength: 6 }),
  }),
);

for (const batched of [false, true]) {
  Deno.test(`flushOfflineEntries (property${batched ? ", batched" : ""}): every offline entry ends landed once, rejected or quarantined, whatever the interleaving`, async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(step, { minLength: 1, maxLength: 14 }),
        serveRead,
        async (steps, read) => {
          const model = batched ? new BatchingModel() : new Model();
          model.serveRead = read;
          const queuedTxnIds: string[] = [];
          let next = 0;
          for (const current of steps) {
            if (current.kind === "offline") {
              const txnId = `offline-${next++}`;
              queuedTxnIds.push(txnId);
              const base = model.history.partition.seq;
              model.outbox.set(txnId, {
                sequence: next,
                createdAt: 0,
                unitId: `unit-${next}`,
                base: { seq: base, txnId: undefined },
                state: "offline",
                commit: fixtureCommit({
                  seq: base + 1,
                  txnId,
                  ops: await saveOps({
                    name: "out",
                    version: model.highWater() + 1,
                  }),
                  executedAt: minuteAt(current.minute),
                }),
              });
            } else if (current.kind === "online") {
              model.land(fixtureCommit({
                seq: model.history.partition.seq + 1,
                txnId: `online-${next++}`,
                at: minuteAt(current.minute),
                fence: 1,
                ops: await saveOps({
                  name: "out",
                  version: model.history.partition.versions("out").at(-1)! +
                      1 || 1,
                  createdAt: minuteAt(current.minute),
                }),
              }));
            } else {
              model.answers = [...current.answers];
              await flushOfflineEntries(model, model.queued(), {
                writer: { host: "h", pid: 1, instance: "p" },
                fence: 1,
                clock: () => new Date("2026-10-30T12:00:00.000Z"),
              });
            }
          }
          model.answers = [];
          // a rejection holds its partition until the next command's flush
          for (let left = model.queued().length; left > 0;) {
            await flushOfflineEntries(model, model.queued(), {
              writer: { host: "h", pid: 1, instance: "p" },
              fence: 1,
              clock: () => new Date("2026-10-30T12:00:00.000Z"),
            });
            const now = model.queued().length;
            if (now === left) break;
            left = now;
          }

          const landed = model.commits.map((commit) => commit.txnId);
          for (const txnId of queuedTxnIds) {
            const kept = model.outbox.get(txnId);
            const times = landed.filter((id) => id === txnId).length;
            // serve holds another commit under it: kept, never taken as landed
            if (model.othersHold.has(txnId)) {
              assertEquals(kept?.state, "rejected", `${txnId} taken as landed`);
              continue;
            }
            if (kept === undefined) {
              assertEquals(times, 1, `${txnId} settled without landing once`);
            } else {
              assertEquals(times, 0, `${txnId} both landed and kept`);
              assertEquals(
                kept.state === "rejected" || kept.state === "quarantined",
                true,
                `${txnId} left ${kept.state ?? "pending"}`,
              );
            }
          }
          for (const txnId of model.outbox.keys()) {
            assertEquals(queuedTxnIds.includes(txnId), true);
          }
        },
      ),
      { numRuns: 200 },
    );
  });
}

type EditStep =
  | { readonly kind: "save"; readonly minute: number }
  | {
    readonly kind: "append" | "delete" | "gc";
    readonly pick: number;
    readonly minute: number;
  }
  | { readonly kind: "online"; readonly minute: number }
  | { readonly kind: "flush"; readonly cutAfter: number | undefined };

const editStep: fc.Arbitrary<EditStep> = fc.oneof(
  fc.record({
    kind: fc.constant("save" as const),
    minute: fc.integer({ min: 0, max: 30 }),
  }),
  fc.record({
    kind: fc.constantFrom("append" as const, "delete" as const, "gc" as const),
    pick: fc.nat(),
    minute: fc.integer({ min: 0, max: 30 }),
  }),
  fc.record({
    kind: fc.constant("online" as const),
    minute: fc.integer({ min: 0, max: 30 }),
  }),
  fc.record({
    kind: fc.constant("flush" as const),
    cutAfter: fc.option(fc.nat({ max: 4 }), { nil: undefined }),
  }),
);

interface OwnVersion {
  readonly queued: number;
  readonly saveTxnId: string;
}

async function playEdits(
  steps: readonly EditStep[],
  batched: boolean,
) {
  const model = batched ? new BatchingModel() : new Model();
  const queuedTxnIds: string[] = [];
  const own: OwnVersion[] = [];
  const theirs = new Map<number, string>();
  let next = 0;
  const currentNumber = (version: OwnVersion): number => {
    const saving = model.outbox.get(version.saveTxnId);
    if (saving !== undefined) return version.queued;
    return model.carry.versions.find((carried) =>
      carried.from === version.queued
    )?.to ?? version.queued;
  };
  const landedMetadata = (number: number): DataMetadata | undefined => {
    for (const commit of [...model.commits].reverse()) {
      for (const op of commit.ops) {
        if (
          op.kind === "data-version" && op.metadata.name === "out" &&
          op.metadata.version === number
        ) {
          return op.metadata;
        }
      }
    }
    return undefined;
  };
  const queue = (ops: readonly Op[], minute: number): string => {
    const txnId = `offline-${next++}`;
    queuedTxnIds.push(txnId);
    const base = model.history.partition.seq;
    model.outbox.set(txnId, {
      sequence: next,
      createdAt: 0,
      unitId: `unit-${next}`,
      base: { seq: base, txnId: undefined },
      state: "offline",
      commit: fixtureCommit({
        seq: base + 1,
        txnId,
        ops,
        executedAt: minuteAt(minute),
      }),
    });
    return txnId;
  };
  const flush = (cutAfter: number | undefined) => {
    model.answers = cutAfter === undefined
      ? []
      : [...Array(cutAfter).fill("land"), "unreachable"];
    return flushOfflineEntries(model, model.queued(), {
      writer: { host: "h", pid: 1, instance: "p" },
      fence: 1,
      clock: () => new Date("2026-10-30T12:00:00.000Z"),
    });
  };
  for (const current of steps) {
    if (current.kind === "save") {
      const version = model.highWater() + 1;
      const txnId = queue(
        await saveOps({ name: "out", version }),
        current.minute,
      );
      own.push({ queued: version, saveTxnId: txnId });
    } else if (
      current.kind === "append" || current.kind === "delete" ||
      current.kind === "gc"
    ) {
      if (own.length === 0) continue;
      const index = current.pick % own.length;
      const target = own[index];
      const number = currentNumber(target);
      if (current.kind === "append") {
        const held = model.outbox.has(target.saveTxnId)
          ? metadata("out", number)
          : landedMetadata(number);
        if (held === undefined) continue;
        const bytes = encodeMetadata(held);
        const expect = model.outbox.has(target.saveTxnId)
          ? await sha256Hex(bytes)
          : model.history.partition.record(
            fixtureChanges().dataKey("out", number, "metadata.yaml"),
          )?.sha256;
        if (expect === undefined) continue;
        queue(
          await toOps(
            fixtureChanges().writeVersion({ kind: "data.append" }, {
              name: "out",
              version: number,
              metadata: held,
              metadataBytes: bytes,
              metadataExpect: { sha256: expect },
              raw: new TextEncoder().encode(`more ${next}`),
            }),
          ),
          current.minute,
        );
      } else {
        queue(
          await toOps(
            fixtureChanges().removeVersion(
              current.kind === "delete" ? "data.delete" : "data.gc",
              "out",
              number,
            ),
          ),
          current.minute,
        );
        own.splice(index, 1);
      }
    } else if (current.kind === "online") {
      // Another writer numbers from serve's log alone, so it may take
      // a number the checkout holds queued.
      const version = model.history.partition.highWater("out") + 1;
      const commit = fixtureCommit({
        seq: model.history.partition.seq + 1,
        txnId: `online-${next++}`,
        at: minuteAt(current.minute),
        fence: 1,
        ops: await saveOps({
          name: "out",
          version,
          text: `theirs ${version}`,
          createdAt: minuteAt(current.minute),
        }),
      });
      model.land(commit);
      const digest = model.history.partition.record(
        fixtureChanges().dataKey("out", version, "raw"),
      )?.sha256;
      if (digest !== undefined) theirs.set(version, digest);
    } else if (current.kind === "flush") {
      await flush(current.cutAfter);
    }
  }
  await flush(undefined);
  return { model, queuedTxnIds, theirs, own, currentNumber };
}

for (const batched of [false, true]) {
  Deno.test(`flushOfflineEntries (property${batched ? ", batched" : ""}): offline saves, appends and removals across entries never touch another writer's version, and every one lands`, async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(editStep, { minLength: 1, maxLength: 16 }),
        async (steps) => {
          const { model, queuedTxnIds, theirs, own, currentNumber } =
            await playEdits(steps, batched);

          const landed = model.commits.map((commit) => commit.txnId);
          for (const txnId of queuedTxnIds) {
            assertEquals(
              model.outbox.get(txnId)?.state,
              undefined,
              `${txnId} was kept, not landed`,
            );
            assertEquals(landed.filter((id) => id === txnId).length, 1);
          }
          for (const [version, digest] of theirs) {
            assertEquals(
              model.history.partition.versions("out").includes(version),
              true,
              `their version ${version} was removed`,
            );
            assertEquals(
              model.history.partition.record(
                fixtureChanges().dataKey("out", version, "raw"),
              )?.sha256,
              digest,
              `their version ${version} was changed`,
            );
          }
          const restated = new Set<number>();
          for (const commit of model.commits) {
            for (const op of commit.ops) {
              if (
                op.kind === "data-version" &&
                op.metadata.tags["_swamp.restates"] !== undefined
              ) {
                restated.add(op.metadata.version);
              }
            }
          }
          const ownLive = model.history.partition.versions("out").filter((v) =>
            !theirs.has(v) && !restated.has(v)
          );
          assertEquals(
            ownLive,
            own.map(currentNumber).sort((a, b) => a - b),
          );
        },
      ),
      { numRuns: 150 },
    );
  });
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)),
  );
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

Deno.test("flushOfflineEntries (property): a batched flush lands every entry exactly as entries sent one at a time do", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(editStep, { minLength: 1, maxLength: 16 }),
      async (generated) => {
        // nothing cut off, so both flushes see the same serve
        const steps = generated.map((step) =>
          step.kind === "flush" ? { ...step, cutAfter: undefined } : step
        );
        const alone = (await playEdits(steps, false)).model;
        const batched = (await playEdits(steps, true)).model;
        const landed = (model: Model) =>
          model.commits.map((commit) => [commit.txnId, commit.seq, commit.ops]);
        assertEquals(landed(batched), landed(alone));
        assertEquals(batched.carry, alone.carry);
      },
    ),
    { numRuns: 200 },
  );
});

type LeaseAnswer = "land" | "unreachable" | "cut-landed" | "cut-unlanded";

type LeaseStep =
  | { readonly kind: "offline" }
  | { readonly kind: "take" | "release" | "other-take" | "other-release" }
  | { readonly kind: "other-write"; readonly minute: number }
  | { readonly kind: "age" }
  | { readonly kind: "flush"; readonly answers: readonly LeaseAnswer[] };

/** a commit lands only under the live lease covering its partition, or under none while no lease covers it */
class LeaseModel extends Model {
  live: { readonly id: string; readonly mine: boolean } | undefined;
  leaseAnswers: LeaseAnswer[] = [];
  readonly retired = new Set<string>();

  retireQueued(
    queued: Commit,
    renumbered: readonly { name: string; from: number; to: number }[],
  ): void {
    for (const { from, to } of renumbered) {
      if (from !== to) this.retired.add(`${queued.txnId}:${from}`);
    }
  }
  #leases = 0;

  take(mine: boolean): string | undefined {
    if (this.live !== undefined) return undefined;
    this.live = { id: `lease-${++this.#leases}`, mine };
    return this.live.id;
  }

  heldLease(): string | undefined {
    return this.live?.mine === true ? this.live.id : undefined;
  }

  markSentMaybe(key: { txnId: string }, at: number): Promise<void> {
    const entry = this.outbox.get(key.txnId);
    if (entry !== undefined) {
      this.outbox.set(key.txnId, { ...entry, sentMaybeAt: at });
    }
    return Promise.resolve();
  }

  compactedThrough(): Promise<number> {
    return Promise.resolve(0);
  }

  override send(commit: Commit, leaseId?: string): Promise<unknown> {
    const answer = this.leaseAnswers.shift() ?? "land";
    if (answer === "unreachable") {
      return Promise.reject(
        new ServeUnreachableError("https://serve.test", "never", new Error()),
      );
    }
    if (leaseId !== this.live?.id) {
      return Promise.reject(
        new CommitRejectedError("lease-lost", "the lease is not held"),
      );
    }
    if (answer !== "cut-unlanded") this.land(commit);
    if (answer === "land") return Promise.resolve();
    return Promise.reject(
      new ServeCommitMayLandError(commit.seq, undefined, "cut off"),
    );
  }
}

const leaseAnswer = fc.constantFrom<LeaseAnswer>(
  "land",
  "land",
  "unreachable",
  "cut-landed",
  "cut-unlanded",
);
const leaseStep: fc.Arbitrary<LeaseStep> = fc.oneof(
  fc.constant({ kind: "offline" as const }),
  fc.constant({ kind: "take" as const }),
  fc.constant({ kind: "release" as const }),
  fc.constant({ kind: "other-take" as const }),
  fc.constant({ kind: "other-release" as const }),
  fc.record({
    kind: fc.constant("other-write" as const),
    minute: fc.integer({ min: 0, max: 30 }),
  }),
  fc.constant({ kind: "age" as const }),
  fc.record({
    kind: fc.constant("flush" as const),
    answers: fc.array(leaseAnswer, { maxLength: 4 }),
  }),
);

/** as the outbox recovery does before a flush: one serve holds is settled */
async function settleLanded(model: LeaseModel): Promise<void> {
  for (const entry of model.queued()) {
    const landed = model.commits.find((commit) =>
      commit.txnId === entry.commit.txnId
    );
    if (landed === undefined) continue;
    const carry = carryOfLanded(entry.commit, landed);
    await model.recordOwnLanded({ txnId: entry.commit.txnId }, 0, carry);
    await model.settle([{ txnId: entry.commit.txnId }]);
    model.retireQueued(entry.commit, carry.versions);
  }
}

Deno.test("flushOfflineEntries (property): across lease releases, other holders, lost replies and takeovers, every queued write lands exactly once or is reported, and the queue drains once no other holder covers it", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(leaseStep, { minLength: 1, maxLength: 16 }),
      async (steps) => {
        const model = new LeaseModel();
        const queuedTxnIds: string[] = [];
        const queuedVersion = new Map<string, number>();
        let next = 0;
        let now = Date.parse("2026-10-30T12:00:00.000Z");
        const flush = async () => {
          await settleLanded(model);
          const entries = model.queued();
          const report = await flushOfflineEntries(model, entries, {
            writer: { host: "h", pid: 1, instance: "p" },
            fence: 1,
            clock: () => new Date(now),
          });
          const waiting = new Set(
            report.waitingWrites.map((write) => write.txnId),
          );
          for (const entry of entries) {
            const kept = model.outbox.get(entry.commit.txnId);
            if (kept?.state === "offline") {
              assertEquals(
                waiting.has(entry.commit.txnId),
                true,
                `${entry.commit.txnId} pending without notice`,
              );
            }
          }
          assertEquals(report.waiting, report.waitingWrites.length);
        };
        for (const current of steps) {
          switch (current.kind) {
            case "offline": {
              const txnId = `offline-${next++}`;
              queuedTxnIds.push(txnId);
              const base = model.history.partition.seq;
              const lease = model.heldLease();
              queuedVersion.set(txnId, model.highWater() + 1);
              model.outbox.set(txnId, {
                sequence: next,
                createdAt: 0,
                unitId: `unit-${next}`,
                base: { seq: base, txnId: undefined },
                state: "offline",
                ...(lease !== undefined
                  ? { lease: { leaseId: lease, fence: 1 } }
                  : {}),
                commit: fixtureCommit({
                  seq: base + 1,
                  txnId,
                  ops: await saveOps({
                    name: "out",
                    version: model.highWater() + 1,
                  }),
                  executedAt: minuteAt(next % 30),
                }),
              });
              break;
            }
            case "take":
              model.take(true);
              break;
            case "other-take":
              model.take(false);
              break;
            case "release":
              if (model.live?.mine === true) model.live = undefined;
              break;
            case "other-release":
              if (model.live?.mine === false) model.live = undefined;
              break;
            case "other-write":
              // the other writer holds the partition, or no one does
              if (model.live?.mine === true) break;
              model.land(fixtureCommit({
                seq: model.history.partition.seq + 1,
                txnId: `online-${next++}`,
                at: minuteAt(current.minute),
                fence: 1,
                ops: await saveOps({
                  name: "out",
                  version: model.history.partition.versions("out").at(-1)! +
                      1 || 1,
                  createdAt: minuteAt(current.minute),
                }),
              }));
              break;
            case "age":
              now += COMPACTED_TXN_RETENTION_MS + 60_000;
              break;
            case "flush":
              model.leaseAnswers = [...current.answers];
              await flush();
              break;
          }
        }
        if (model.live?.mine === false) model.live = undefined;
        model.leaseAnswers = [];
        await flush();
        await settleLanded(model);

        const landed = model.commits.map((commit) => commit.txnId);
        for (const txnId of queuedTxnIds) {
          assertEquals(
            landed.filter((id) => id === txnId).length,
            1,
            `${txnId} did not land exactly once`,
          );
          assertEquals(model.outbox.has(txnId), false, `${txnId} kept`);
        }
        const versions = model.commits.flatMap((commit) =>
          commit.ops.flatMap((op) =>
            op.kind === "data-version" ? [op.metadata.version] : []
          )
        );
        assertEquals(new Set(versions).size, versions.length);
        for (const txnId of queuedTxnIds) {
          const queuedAt = queuedVersion.get(txnId)!;
          const landedAt = model.commits.find((commit) =>
            commit.txnId === txnId
          )!.ops.find((op) => op.kind === "data-version");
          const at = landedAt?.kind === "data-version"
            ? landedAt.metadata.version
            : undefined;
          assertEquals(
            model.retired.has(`${txnId}:${queuedAt}`),
            at !== queuedAt,
            `${txnId} queued at ${queuedAt}, landed at ${at}`,
          );
        }
      },
    ),
    { numRuns: 300 },
  );
});
