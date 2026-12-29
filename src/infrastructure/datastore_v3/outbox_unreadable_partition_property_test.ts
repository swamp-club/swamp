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
import fc from "fast-check";
import { ChunkStore } from "../../domain/datastore_v3/chunk_store.ts";
import { Commit } from "../../domain/datastore_v3/commit.ts";
import type { OutboxEntry } from "../../domain/datastore_v3/commit_outbox.ts";
import { MayLandLaterError } from "../../domain/datastore_v3/commit_log_unit_of_work.ts";
import { createIntent } from "../../domain/datastore_v3/intent.ts";
import {
  encodeMetadata,
  metadata,
  MODEL_TYPE,
  toOps,
} from "../../domain/datastore_v3/offline_rebase_test_helpers.ts";
import type { Op } from "../../domain/datastore_v3/op.ts";
import { putOp } from "../../domain/datastore_v3/op.ts";
import {
  type PartitionKey,
  partitionOf,
} from "../../domain/datastore_v3/partition_key.ts";
import { RecordKey } from "../../domain/datastore_v3/record_key.ts";
import { ModelChanges } from "../../domain/datastore_v3/repository_changes.ts";
import { initializeLogging } from "../logging/logger.ts";
import { createCommitLogUnitOfWork } from "./commit_log_unit_of_work.ts";
import {
  contextHook,
  runPartition,
  runPut,
  unitOptions,
} from "./commit_log_test_helpers.ts";
import {
  type OutboxRecoveryReport,
  recoverCommitOutbox,
} from "./commit_outbox_recovery.ts";
import type { OfflineFlushPort } from "./offline_flush.ts";
import { ServeCatchUp } from "./serve_catch_up.ts";
import {
  CachedServeStorage,
  ServeChunkStorage,
} from "./serve_datastore_storage.ts";
import { isRetryableRejection } from "../../domain/datastore_v3/rejected_write.ts";
import { createServeCommitSink } from "./serve_commit_sink.ts";
import {
  ServeCommitRefusedError,
  ServeCommitRejectedError,
  ServePartitionUnreadableError,
} from "./serve_upstream_errors.ts";
import { ServeUpstreamState } from "./serve_upstream_state.ts";
import {
  FakeServe,
  removeTempDir,
  serveStamped,
} from "./serve_upstream_test_helpers.ts";
import { SqliteCommitOutbox } from "./sqlite_commit_outbox.ts";
import { SqliteCommitStore } from "./sqlite_commit_store.ts";

await initializeLogging({});

const IDS = [
  "a1111111-1111-4111-8111-111111111111",
  "b2222222-2222-4222-8222-222222222222",
] as const;
const SHARED = "c3333333-3333-4333-8333-333333333333";
const DEAD = { host: "host-a", pid: 4242, instance: "dead" };
const NOW = new Date("2026-10-15T12:00:00.000Z");
const NO_SYNC = {
  syncFile: () => Promise.resolve(),
  syncDirectory: () => Promise.resolve(),
};

const definitionOf = (id: string) => partitionOf({ kind: "definition", id });
const dataOf = (id: string) =>
  partitionOf({ kind: "model", type: MODEL_TYPE, id });

class Killed extends Error {}

/**
 * a member who may write an auto-definition but never read it, and reads a
 * behavior's data only once its definition is there; as serve does, it judges
 * access before it looks a txnId up, and a name after
 */
class MemberServe extends FakeServe {
  readonly refusesCreates = new Set<string>();
  readonly takenNames = new Set<string>();
  /** behaviors whose data the member may write and no longer read */
  readonly withheldData = new Set<string>();
  killAfterLanding = 0;
  override stampsReplies = true;

  constructor() {
    super();
    for (const id of IDS) {
      this.unreadablePartitions.add(definitionOf(id).toString());
      this.unreadablePartitions.add(dataOf(id).toString());
    }
  }

  override async postCommit(
    ...args: Parameters<FakeServe["postCommit"]>
  ): ReturnType<FakeServe["postCommit"]> {
    const [partition, envelope] = args;
    const { identity } = partition;
    if (identity.kind === "definition") {
      if (this.refusesCreates.has(identity.id)) {
        throw new ServeCommitRefusedError(
          "forbidden",
          "forbidden",
          0,
          "Not authorized",
        );
      }
      const log = this.logs.get(partition.toString()) ?? [];
      if (
        this.takenNames.has(identity.id) &&
        !log.some((entry) => entry.txnId === envelope.txnId)
      ) {
        throw new ServeCommitRejectedError(
          "name-taken",
          "commit_name-taken",
          "Another definition already has the name",
        );
      }
    }
    try {
      const reply = await super.postCommit(...args);
      if (identity.kind === "model" && this.withheldData.has(identity.id)) {
        this.hidden.add(envelope.txnId);
      }
      // a reply shows a commit only where the partition may be read
      return this.unreadablePartitions.has(partition.toString())
        ? { seq: reply.seq, duplicate: reply.duplicate }
        : reply;
    } finally {
      this.showData();
      if (this.killAfterLanding > 0 && --this.killAfterLanding === 0) {
        // deno-lint-ignore no-unsafe-finally
        throw new Killed();
      }
    }
  }

  showData(): void {
    for (const id of IDS) {
      if (this.withheldData.has(id)) continue;
      if (this.head(definitionOf(id)) > 0) {
        this.unreadablePartitions.delete(dataOf(id).toString());
      }
    }
  }
}

async function definitionOps(id: string, note: number): Promise<Op[]> {
  return [
    await putOp({
      intent: createIntent({
        kind: "auto-definition.save",
        autoDefinition: { id },
      }),
      key: RecordKey.create(`auto-definitions/test/${id}.yaml`),
      inline: btoa(`id: ${id}\nname: n-${id}\nnote: ${note}\n`),
    }),
  ];
}

function dataOps(id: string, version: number): Promise<Op[]> {
  const meta = metadata("out", version);
  return toOps(
    new ModelChanges(MODEL_TYPE, id).writeVersion({ kind: "data.save" }, {
      name: "out",
      version,
      metadata: meta,
      metadataBytes: encodeMetadata(meta),
      raw: new TextEncoder().encode(`out@${version}`),
    }),
  );
}

type Fault = "none" | "never" | "maybe" | "kill";

type Step =
  | { readonly kind: "offline-new"; readonly id: number; readonly run: boolean }
  | { readonly kind: "stuck"; readonly id: number; readonly landed: boolean }
  | { readonly kind: "edited"; readonly id: number; readonly hidden: boolean }
  | { readonly kind: "offline-edit" | "refused-online"; readonly id: number }
  | { readonly kind: "refuse" | "allow" | "rival"; readonly id: number }
  // refused as stale over data they may not read, then offline on that head
  | { readonly kind: "stale-data"; readonly id: number }
  | {
    readonly kind: "command";
    readonly fault: Fault;
    readonly at: number;
  };

// mostly one behavior, so a history dwells on it
const id = fc.constantFrom(0, 0, 0, 1);
const step: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("offline-new" as const),
      id,
      run: fc.boolean(),
    }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constantFrom(
        "offline-edit" as const,
        "offline-edit" as const,
        "refused-online" as const,
        "refuse" as const,
        "allow" as const,
        "rival" as const,
        "stale-data" as const,
      ),
      id,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("edited" as const),
      id,
      hidden: fc.boolean(),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("stuck" as const),
      id,
      landed: fc.boolean(),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("command" as const),
      fault: fc.constantFrom<Fault>("none", "none", "never", "maybe", "kill"),
      at: fc.nat({ max: 3 }),
    }),
  },
);

/** many histories start from a create that landed, or landed unconfirmed */
const history: fc.Arbitrary<Step[]> = fc.tuple(
  fc.constantFrom<Step[]>([], [
    { kind: "offline-new", id: 0, run: false },
    { kind: "command", fault: "none", at: 0 },
  ], [
    { kind: "offline-new", id: 0, run: false },
    { kind: "command", fault: "kill", at: 0 },
  ], [
    { kind: "stuck", id: 0, landed: true },
    { kind: "refuse", id: 0 },
  ]),
  fc.array(step, { minLength: 1, maxLength: 12 }),
).map(([before, steps]) => [...before, ...steps]);

/** each fails when one rule of the outbox is removed; always run */
const PINNED: readonly Step[][] = [
  // the feed shows the second edit and withholds the first
  [
    { kind: "offline-new", id: 0, run: false },
    { kind: "command", fault: "none", at: 0 },
    { kind: "offline-edit", id: 0 },
    { kind: "edited", id: 0, hidden: true },
    { kind: "edited", id: 0, hidden: false },
  ],
  [
    { kind: "offline-new", id: 0, run: false },
    { kind: "command", fault: "none", at: 0 },
    { kind: "stale-data", id: 0 },
  ],
  [{ kind: "stuck", id: 0, landed: false }, { kind: "offline-edit", id: 0 }],
  // refused for a grant, then granted
  [
    { kind: "refuse", id: 0 },
    { kind: "offline-new", id: 0, run: true },
    { kind: "command", fault: "none", at: 0 },
    { kind: "allow", id: 0 },
  ],
  [
    { kind: "offline-new", id: 0, run: false },
    { kind: "command", fault: "kill", at: 0 },
    { kind: "refuse", id: 0 },
    { kind: "edited", id: 0, hidden: false },
  ],
  [{ kind: "offline-new", id: 0, run: false }, {
    kind: "command",
    fault: "kill",
    at: 0,
  }, { kind: "refuse", id: 0 }],
  [{ kind: "stuck", id: 0, landed: true }, { kind: "refuse", id: 0 }, {
    kind: "offline-edit",
    id: 0,
  }],
  [
    { kind: "stuck", id: 0, landed: true },
    { kind: "offline-edit", id: 0 },
    { kind: "edited", id: 0, hidden: true },
    { kind: "offline-edit", id: 0 },
    { kind: "offline-new", id: 0, run: false },
  ],
  [
    { kind: "offline-new", id: 0, run: false },
    { kind: "offline-edit", id: 0 },
    { kind: "stuck", id: 0, landed: false },
  ],
  [{ kind: "offline-new", id: 0, run: false }],
  [{ kind: "offline-new", id: 0, run: false }, {
    kind: "command",
    fault: "none",
    at: 0,
  }],
  [{ kind: "refuse", id: 0 }, { kind: "offline-new", id: 0, run: false }, {
    kind: "offline-edit",
    id: 0,
  }],
  [{ kind: "refused-online", id: 0 }, { kind: "edited", id: 0, hidden: false }],
  [
    { kind: "offline-new", id: 0, run: false },
    { kind: "command", fault: "none", at: 0 },
    { kind: "offline-edit", id: 0 },
    { kind: "offline-edit", id: 0 },
    { kind: "edited", id: 0, hidden: true },
  ],
];

class Checkout {
  readonly serve = new MemberServe();
  readonly #store: SqliteCommitStore;
  readonly #state: ServeUpstreamState;
  readonly outbox: SqliteCommitOutbox;
  readonly #cache: CachedServeStorage;
  readonly #lifetime = new AbortController();
  /** queued offline, in order */
  readonly queued: Commit[] = [];
  /** left pending by a process that ended, as an older swamp leaves them */
  readonly pending: Commit[] = [];
  readonly reports: OutboxRecoveryReport[] = [];
  readonly created = new Set<string>();
  readonly hiddenEdits = new Set<string>();
  /** serve had a reason to refuse something */
  troubled = false;
  #next = 0;
  #fence = 1;

  constructor(readonly dir: string) {
    this.#store = SqliteCommitStore.open(join(dir, "commits.db"), {
      follower: true,
    });
    this.#state = ServeUpstreamState.open(join(dir, "serve_upstream.db"));
    this.outbox = new SqliteCommitOutbox(join(dir, "outbox.db"), {
      clock: () => NOW,
    });
    this.#cache = new CachedServeStorage(
      join(dir, "datastore"),
      new ServeChunkStorage(this.serve),
      NO_SYNC,
    );
  }

  async close(): Promise<void> {
    this.#lifetime.abort();
    this.#state.close();
    await this.outbox.close();
    await this.#store.close();
    await removeTempDir(this.dir);
  }

  /** what a new process opens: nothing the last one held in memory */
  #process() {
    const catchUp = new ServeCatchUp({
      client: this.serve,
      commitStore: this.#store,
      state: this.#state,
      copyDir: this.dir,
      namespace: "",
    });
    const sink = createServeCommitSink({
      client: this.serve,
      commitStore: this.#store,
      catchUp,
      chunkCache: this.#cache,
      outbox: this.outbox,
      signal: () => this.#lifetime.signal,
      takeoverRideOut: { budgetMs: 0 },
    });
    return { catchUp, sink };
  }

  async #prepare(
    partition: PartitionKey,
    ops: readonly Op[],
    unitId: string,
    offline: boolean,
  ): Promise<Commit> {
    const base = await this.#process().sink.upstream.headIdentity(
      "",
      partition,
    );
    const commit = Commit.create({
      seq: base.seq + 1,
      partition,
      namespace: "",
      txnId: `txn-${this.#next++}`,
      writer: DEAD,
      fence: 1,
      at: NOW.toISOString(),
      executedAt: NOW.toISOString(),
      ops,
    });
    await this.outbox.prepare({
      commit,
      unitId,
      base,
      ...(offline ? { queuedOffline: true } : {}),
    });
    (offline ? this.queued : this.pending).push(commit);
    return commit;
  }

  async play(current: Step): Promise<void> {
    if (current.kind === "command") {
      await this.command(current.fault, current.at);
      return;
    }
    const target = IDS[current.id];
    const definition = definitionOf(target);
    const unitId = `unit-${this.#next}`;
    switch (current.kind) {
      case "offline-new":
        if (this.created.has(target)) return;
        this.created.add(target);
        await this.#prepare(
          definition,
          await definitionOps(target, 0),
          unitId,
          true,
        );
        await this.#prepare(
          dataOf(target),
          await dataOps(target, 1),
          unitId,
          true,
        );
        if (
          current.run && this.queued.every((c) => c.partition.kind !== "run")
        ) {
          await this.#prepare(
            runPartition(),
            [await runPut("succeeded")],
            unitId,
            true,
          );
        }
        return;
      case "offline-edit":
        if (!this.created.has(target)) return;
        await this.#prepare(
          definition,
          await definitionOps(target, this.#next),
          unitId,
          true,
        );
        return;
      case "stuck":
        if (this.created.has(target)) return;
        this.created.add(target);
        {
          const commit = await this.#prepare(
            definition,
            await definitionOps(target, 0),
            unitId,
            false,
          );
          if (current.landed) {
            this.serve.land(
              serveStamped(1, commit.ops, definition, commit.txnId),
            );
            this.serve.showData();
          }
        }
        return;
      case "refused-online": {
        const fresh = crypto.randomUUID();
        this.serve.unreadablePartitions.add(definitionOf(fresh).toString());
        this.serve.refusesCreates.add(fresh);
        const { sink } = this.#process();
        const unit = createCommitLogUnitOfWork(
          contextHook(),
          unitOptions(sink, this.#cache, { fence: this.#fence }),
        );
        const [op] = await definitionOps(fresh, 0);
        await unit.stageOp({ partition: definitionOf(fresh), op });
        const error = await unit.commit().then(() => undefined, (e) => e);
        assert(error !== undefined, "serve refuses it");
        assert(!(error instanceof MayLandLaterError), String(error));
        const left = (await this.outbox.entries()).entries.filter((entry) =>
          entry.commit.partition.equals(definitionOf(fresh))
        );
        assertEquals(left.length, 0, "a refusal leaves nothing to recover");
        return;
      }
      case "refuse":
        // without the grant the feed shows nothing of it either
        this.troubled = true;
        this.serve.refusesCreates.add(target);
        for (
          const { txnId } of this.serve.logs.get(definition.toString()) ?? []
        ) {
          this.serve.hidden.add(txnId);
        }
        return;
      case "allow":
        this.serve.refusesCreates.delete(target);
        if (this.serve.withheldData.delete(target)) {
          for (
            const { txnId } of this.serve.logs.get(dataOf(target).toString()) ??
              []
          ) {
            this.serve.hidden.delete(txnId);
            this.hiddenEdits.delete(txnId);
          }
          this.serve.showData();
        }
        return;
      case "stale-data": {
        if (this.serve.head(definition) === 0) return;
        this.troubled = true;
        const data = dataOf(target);
        this.serve.withheldData.add(target);
        this.serve.unreadablePartitions.add(data.toString());
        const seq = this.serve.head(data) + 1;
        const txnId = `theirs-${this.#next++}`;
        this.hiddenEdits.add(txnId);
        this.serve.land(
          serveStamped(seq, await dataOps(target, seq), data, txnId),
          { hidden: true },
        );
        const unit = createCommitLogUnitOfWork(
          contextHook(),
          unitOptions(this.#process().sink, this.#cache, {
            fence: this.#fence,
          }),
        );
        for (const op of await dataOps(target, seq)) {
          await unit.stageOp({ partition: data, op });
        }
        const error = await unit.commit().then(() => undefined, (e) => e);
        assert(error !== undefined, "serve refuses it as stale");
        const queued = await this.#prepare(
          data,
          await dataOps(target, seq + 1),
          unitId,
          true,
        );
        assertEquals(queued.seq, seq + 1, "queued on the head serve named");
        return;
      }
      case "rival":
        this.troubled = true;
        this.serve.takenNames.add(target);
        return;
      case "edited": {
        // someone else edits what this checkout created
        this.troubled = true;
        const seq = this.serve.head(definition);
        if (seq === 0) return;
        const txnId = `theirs-${this.#next++}`;
        if (current.hidden) this.hiddenEdits.add(txnId);
        this.serve.land(
          serveStamped(
            seq + 1,
            await definitionOps(target, 1000 + this.#next),
            definition,
            txnId,
          ),
          { hidden: current.hidden },
        );
        return;
      }
    }
  }

  /** one writing command: recovery and flush, then a write of its own */
  async command(fault: Fault, at: number): Promise<void> {
    this.serve.postFaults.length = 0;
    this.serve.killAfterLanding = fault === "kill" ? at + 1 : 0;
    let posts = 0;
    this.serve.beforePost = () => {
      if (posts++ === at && (fault === "never" || fault === "maybe")) {
        this.serve.postFaults.unshift({ kind: fault });
      }
      return Promise.resolve();
    };
    try {
      await this.#recover();
      await this.#writeShared();
    } catch (error) {
      if (fault === "none") throw error;
      const expected = fault === "kill"
        ? error instanceof Killed ||
          (error instanceof MayLandLaterError && error.cause instanceof Killed)
        : true;
      if (!expected) throw error;
    } finally {
      this.serve.beforePost = undefined;
      this.serve.killAfterLanding = 0;
    }
  }

  async #recover(): Promise<void> {
    const { sink, catchUp } = this.#process();
    this.#fence++;
    await this.outbox.recordFence(this.#fence);
    const signal = this.#lifetime.signal;
    await catchUp.catchUp(signal);
    const outbox = this.outbox;
    const store = this.#store;
    const port: OfflineFlushPort = {
      catchUpPartition: async (ns, partition) => {
        try {
          await catchUp.catchUpPartition(ns, partition, signal);
        } catch (error) {
          if (error instanceof ServePartitionUnreadableError) {
            await catchUp.catchUp(signal);
          }
          throw error;
        }
      },
      partitionState: (ns, partition) => store.partitionState(ns, partition),
      partitionCommits: async (ns, partition) =>
        (await store.readPartition(ns, partition, 1, 500)).map((change) =>
          change.commit
        ),
      head: (ns, partition) => catchUp.headOf(ns, partition),
      send: (commit, leaseId) =>
        sink.upstream.appendUnderLease(commit, leaseId),
      encodeMetadata,
      storeChunks: () => {
        throw new Error("the fixtures inline everything");
      },
      mark: (keys, state, reason, code) =>
        outbox.markState(keys, state, reason, code),
      settle: (keys) => outbox.settle(keys),
      recordOwnLanded: (key, when, carry) =>
        outbox.recordLandedOffline(key, when, 1e12, carry),
      ownLanded: (ns, partition) =>
        outbox.landedOfflineTxnIds(ns, partition.toString()),
      landedCarry: (ns, partition) =>
        outbox.landedOfflineCarry(ns, partition.toString()),
      markSentMaybe: (key, when) => outbox.markSentMaybe(key, when),
      clearSentMaybe: (key) => outbox.clearSentMaybe(key),
      provenNeverRan: (txnId) => sink.upstream.provenNeverRan(txnId),
    };
    this.reports.push(
      await recoverCommitOutbox(
        {
          outbox,
          commitStore: sink.upstream,
          chunkStore: new ChunkStore(this.#cache),
          offline: port,
        },
        {
          fence: this.#fence,
          writer: { host: "host-a", pid: 7, instance: `p-${this.#fence}` },
          writerAlive: () => false,
          clock: () => NOW,
          signal,
          forwarded: true,
        },
      ),
    );
  }

  async #writeShared(): Promise<void> {
    const { sink, catchUp } = this.#process();
    await catchUp.catchUpPartition("", dataOf(SHARED), this.#lifetime.signal);
    const version = (await sink.upstream.head("", dataOf(SHARED))).seq + 1;
    const unit = createCommitLogUnitOfWork(
      contextHook(),
      unitOptions(sink, this.#cache, { fence: this.#fence }),
    );
    for (const op of await dataOps(SHARED, version)) {
      await unit.stageOp({ partition: dataOf(SHARED), op });
    }
    await unit.commit();
  }

  landed(txnId: string): number {
    return [...this.serve.logs.values()].flat().filter((entry) =>
      entry.txnId === txnId
    ).length;
  }

  async kept(): Promise<Map<string, OutboxEntry>> {
    return new Map(
      (await this.outbox.entries()).entries.map((entry) => [
        entry.commit.txnId,
        entry,
      ]),
    );
  }
}

async function check(checkout: Checkout): Promise<void> {
  const kept = await checkout.kept();
  const refusedCreates = new Set<string>();
  for (const commit of checkout.queued) {
    const { txnId, partition } = commit;
    const entry = kept.get(txnId);
    const landed = checkout.landed(txnId);
    if (entry === undefined) {
      assertEquals(landed, 1, `${txnId} left the outbox without landing once`);
      continue;
    }
    assert(
      ["offline", "rejected", "quarantined"].includes(entry.state ?? ""),
      `${txnId} is kept with no state`,
    );
    if (landed > 0) {
      // still queued claims nothing: the next flush finds it landed
      if (entry.state === "offline") continue;
      assert(
        entry.stateReason?.includes("may already be in the datastore") ===
          true,
        `${txnId} landed and is reported as if it had not: ${entry.stateReason}`,
      );
      continue;
    }
    if (
      partition.identity.kind === "definition" &&
      checkout.serve.head(partition) === 0
    ) {
      refusedCreates.add(partition.identity.id);
    }
  }
  for (const target of IDS) {
    const data = checkout.serve.head(dataOf(target));
    if (data > 0) {
      assert(
        checkout.serve.head(definitionOf(target)) > 0,
        "data landed under a behavior that was never created",
      );
    }
    if (refusedCreates.has(target)) assertEquals(data, 0);
    // what was queued never lands past an edit it could not see, its base's too
    for (const partition of [definitionOf(target), dataOf(target)]) {
      const log = checkout.serve.logs.get(partition.toString()) ?? [];
      for (const queued of [...checkout.queued, ...checkout.pending]) {
        if (!queued.partition.equals(partition)) continue;
        const at = log.findIndex(({ txnId }) => txnId === queued.txnId);
        const unseen = log.slice(Math.max(queued.seq - 2, 0), Math.max(at, 0))
          .filter(({ txnId }) => checkout.hiddenEdits.has(txnId));
        assertEquals(
          unseen.map(({ txnId }) => txnId),
          [],
          `${queued.txnId} landed over an edit this checkout never saw`,
        );
      }
    }
  }
  for (const { drops } of checkout.reports) {
    for (const drop of drops) {
      if (checkout.landed(drop.entry.commit.txnId) === 0) continue;
      assertEquals(
        drop.uncertain,
        true,
        `${drop.entry.commit.txnId} landed and its drop says it did not`,
      );
    }
  }
}

Deno.test("recoverCommitOutbox (property): what a member may write but not read never stops their commands, and is sent as queued, or kept and reported with all recorded under it (swamp-club#6579)", async () => {
  await fc.assert(
    fc.asyncProperty(
      history,
      async (steps) => {
        const checkout = new Checkout(
          await Deno.makeTempDir({ prefix: "swamp-unreadable-" }),
        );
        try {
          await checkout.outbox.recordFence(1);
          for (const current of steps) {
            await checkout.play(current);
            await check(checkout);
          }
          await checkout.command("none", 0);
          await checkout.command("none", 0);
          await check(checkout);
          if (!checkout.troubled) {
            assertEquals([...(await checkout.kept()).keys()], []);
          }
          // the grant arrives: nothing goes on waiting for it
          for (const id of [0, 1]) await checkout.play({ kind: "allow", id });
          // a partition's refused entries leave its queue one a command
          for (let i = checkout.queued.length; i >= 0; i--) {
            await checkout.command("none", 0);
          }
          await check(checkout);
          for (const [txnId, entry] of await checkout.kept()) {
            assert(
              entry.state === "rejected" && !isRetryableRejection(entry),
              `${txnId} still waits: ${entry.state} ${entry.stateCode}`,
            );
          }
        } finally {
          await checkout.close();
        }
      },
    ),
    {
      numRuns: 120 + PINNED.length,
      examples: PINNED.map((steps): [Step[]] => [steps]),
    },
  );
});
