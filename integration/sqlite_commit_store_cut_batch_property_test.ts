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
import { DatabaseSync } from "node:sqlite";
import fc from "fast-check";
import type { Op } from "../src/domain/datastore_v3/op.ts";
import { putOp } from "../src/domain/datastore_v3/op.ts";
import { CommitRejectedError } from "../src/domain/datastore_v3/partition.ts";
import {
  arbCommand,
  base64,
  buildOp,
  type Command,
  dataKey,
  emptyModel,
  expected,
  type Model,
  modelAppend,
  modelCommit,
  modelIntent,
  modelPartition,
  NAMES,
  observe,
  type OpSpec,
  versionOp,
} from "../src/domain/datastore_v3/v3_test_helpers.ts";
import { SqliteCommitStore } from "../src/infrastructure/datastore_v3/sqlite_commit_store.ts";

const NAMESPACES = ["", "ns1", "ns2", "ns3", "ns4", "ns5"];

/**
 * a data.rename as the repository stages one: version writes of both names under
 * the rename intent, which permits only puts
 */
const arbRename = fc.record({
  from: fc.constantFrom(...NAMES),
  version: fc.integer({ min: 1, max: 6 }),
}).map(({ from, version }) => ({ rename: { from, version } }));

/** a save with no precondition: random commands alone are mostly refused */
const arbSave = fc.record({
  name: fc.constantFrom(...NAMES),
  version: fc.integer({ min: 1, max: 400 }),
  content: fc.constantFrom("x" as const, "y" as const, "z" as const),
}).map(({ name, version, content }) => ({
  command: {
    seqOffset: 0,
    reuseTxn: undefined,
    // the highest fence the random commands use, so no lease makes it stale
    fence: 6,
    ops: [
      {
        kind: "put" as const,
        name,
        version,
        content,
        append: false,
        expect: undefined,
      },
      { kind: "data-version" as const, name, version },
    ],
  } satisfies Command,
}));

const arbStep = fc.oneof(
  { weight: 4, arbitrary: arbSave },
  { weight: 4, arbitrary: arbCommand.map((command) => ({ command })) },
  { weight: 1, arbitrary: arbRename },
);

type Step =
  | { command: Command }
  | { rename: { from: (typeof NAMES)[number]; version: number } };

const arbPlaced = fc.record({
  partition: fc.nat({ max: NAMESPACES.length - 1 }),
  step: arbStep,
});

const arbRun = fc.record({
  partitions: fc.integer({ min: 2, max: NAMESPACES.length }),
  log: fc.array(arbPlaced, { minLength: 20, maxLength: 150 }),
  // never a retry: compaction prunes the txnIds of what it folded here, which a
  // writer prunes only past its retry bound
  appends: fc.array(
    arbPlaced.map((p) =>
      "command" in p.step
        ? {
          ...p,
          step: { command: { ...p.step.command, reuseTxn: undefined } },
        }
        : p
    ),
    { maxLength: 12 },
  ),
  // percentages: a double draws mostly its bounds, which fold nothing or all
  foldPercent: fc.integer({ min: 1, max: 100 }),
  // mostly absent, so most runs compact and the cut is what is exercised
  mark: fc.oneof(
    { weight: 2, arbitrary: fc.constant(undefined) },
    { weight: 1, arbitrary: fc.integer({ min: -10, max: 100 }) },
  ),
  // mostly small, so a run spans several batches to cut
  batchSize: fc.oneof(
    { weight: 3, arbitrary: fc.integer({ min: 1, max: 8 }) },
    { weight: 1, arbitrary: fc.integer({ min: 1, max: 250 }) },
  ),
  sliceMs: fc.constantFrom(0, 50),
  // each look at the batch's elapsed time, per phase: spent or not
  cuts: fc.array(fc.boolean(), { minLength: 1, maxLength: 40 }),
});

/** each partition's commands, kept valid against the domain model */
class Harness {
  readonly models = new Map<string, Model>();
  readonly #used = new Map<string, string[]>();
  #fresh = 0;

  async apply(
    store: SqliteCommitStore,
    namespace: string,
    step: Step,
  ): Promise<void> {
    const model = this.models.get(namespace) ?? emptyModel();
    const used = this.#used.get(namespace) ?? [];
    let specs: OpSpec[];
    let ops: Op[];
    let seq = model.seq + 1;
    let txnId = `txn-${namespace}-${this.#fresh++}`;
    let fence: number | undefined;
    if ("command" in step) {
      const { command } = step;
      specs = command.ops;
      ops = [];
      for (const spec of specs) ops.push(await buildOp(spec));
      seq = Math.max(1, model.seq + 1 + command.seqOffset);
      if (command.reuseTxn !== undefined && used.length > 0) {
        txnId = used[command.reuseTxn % used.length];
      }
      fence = command.fence;
    } else {
      const { from, version } = step.rename;
      const to = NAMES.find((name) => name !== from)!;
      const put = (name: (typeof NAMES)[number]): OpSpec => ({
        kind: "put",
        name,
        version,
        content: "x",
        append: false,
        expect: undefined,
      });
      specs = [
        put(to),
        { kind: "data-version", name: to, version },
        put(from),
        { kind: "data-version", name: from, version },
      ];
      const intent = modelIntent({ kind: "data.rename", name: from, to });
      ops = [
        await putOp({ intent, key: dataKey(to, version), inline: base64("x") }),
        versionOp(to, version),
        await putOp({
          intent,
          key: dataKey(from, version),
          inline: base64("x"),
        }),
        versionOp(from, version),
      ];
    }
    const commit = modelCommit(seq, ops, {
      namespace,
      txnId,
      ...(fence !== undefined ? { fence } : {}),
    });
    let landed = false;
    try {
      const result = await store.append(commit);
      landed = result.kind === "appended";
    } catch (error) {
      if (!(error instanceof CommitRejectedError)) throw error;
    }
    const reference = await modelAppend(model, commit, specs);
    assertEquals(
      landed,
      reference.result.kind === "appended",
      "the store and the model agree on what lands",
    );
    this.models.set(namespace, reference.model);
    if (landed) this.#used.set(namespace, [...used, txnId]);
  }
}

async function baseOf(store: SqliteCommitStore): Promise<string[]> {
  const entries: string[] = [];
  let after: string | undefined;
  do {
    const page = await store.readCompactedBase(after, 100);
    entries.push(...page.entries.map((entry) => JSON.stringify(entry)));
    after = page.next;
  } while (after !== undefined);
  return entries;
}

function compactedTxns(path: string): string[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return (db.prepare("SELECT txn_id FROM compacted_txns ORDER BY txn_id")
      .all() as { txn_id: string }[]).map((row) => row.txn_id);
  } finally {
    db.close();
  }
}

async function stateOf(
  store: SqliteCommitStore,
  path: string,
  namespaces: string[],
) {
  const partitions: Record<string, unknown> = {};
  for (const namespace of namespaces) {
    partitions[namespace] = observe(
      await store.partitionState(namespace, modelPartition()),
    );
  }
  const point = await store.compactionPoint();
  return {
    point,
    base: await baseOf(store),
    stored: (await store.changesSince(point, 10_000)).map((change) =>
      JSON.stringify(change.commit)
    ),
    txns: compactedTxns(path),
    partitions,
  };
}

Deno.test("SqliteCommitStore: a compaction cut at random points, with appends landing between its batches, ends equal to an uncut one (swamp-club#5446)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-cut-batch-property-" });
  const prune = new Date(Date.now() + 60_000);
  try {
    await fc.assert(
      fc.asyncProperty(arbRun, async (run) => {
        const namespaces = NAMESPACES.slice(0, run.partitions);
        const placed = (p: { partition: number; step: Step }) => ({
          namespace: namespaces[p.partition % namespaces.length],
          step: p.step,
        });
        const cutPath = join(dir, `${crypto.randomUUID()}.db`);
        const wholePath = join(dir, `${crypto.randomUUID()}.db`);
        const cut = SqliteCommitStore.open(cutPath);
        const whole = SqliteCommitStore.open(wholePath);
        try {
          const cutHarness = new Harness();
          const wholeHarness = new Harness();
          for (const p of run.log.map(placed)) {
            await cutHarness.apply(cut, p.namespace, p.step);
            await wholeHarness.apply(whole, p.namespace, p.step);
          }
          const head = cut.highWaterMark().cursor;
          if (head === 0) return;
          const mark = run.mark === undefined
            ? undefined
            : Math.max(-1, Math.floor((run.mark * head) / 100));
          const candidate = await cut.compactionStatus({
            commits: head - Math.ceil((run.foldPercent * head) / 100),
            since: "9999-12-31T00:00:00.000Z",
            ...(mark !== undefined ? { replicatedThrough: mark } : {}),
          });
          const through = candidate.through;

          let look = 0;
          const appends = run.appends.map(placed);
          // one at a time, in order, as the uncut run applies them
          let landing = Promise.resolve();
          try {
            if (through !== undefined) {
              await cut.compactHistory(through, {
                batchSize: run.batchSize,
                batchBudgetMs: 100,
                sliceMs: run.sliceMs,
                batchElapsedMs: () =>
                  run.cuts[look++ % run.cuts.length] ? 100 : 0,
                pruneTxnsBefore: prune,
                pruneRemovedBefore: prune,
                onBatch: () => {
                  // every batch prunes, a cut one too: past a cutoff after
                  // every commit, only the point's own txnId is left
                  assert(
                    compactedTxns(cutPath).length <= 1,
                    "a committed batch left compacted txnIds unpruned",
                  );
                  const next = appends.shift();
                  if (next !== undefined) {
                    landing = landing.then(() =>
                      cutHarness.apply(cut, next.namespace, next.step)
                    );
                  }
                },
              });
              await whole.compactHistory(through, {
                batchSize: run.batchSize,
                pruneTxnsBefore: prune,
                pruneRemovedBefore: prune,
              });
            }
          } finally {
            await landing.catch(() => {});
          }
          await landing;
          for (const next of appends) {
            await cutHarness.apply(cut, next.namespace, next.step);
          }
          for (const next of run.appends.map(placed)) {
            await wholeHarness.apply(whole, next.namespace, next.step);
          }

          const cutState = await stateOf(cut, cutPath, namespaces);
          assertEquals(cutState, await stateOf(whole, wholePath, namespaces));
          for (const namespace of namespaces) {
            assertEquals(
              cutState.partitions[namespace],
              expected(cutHarness.models.get(namespace) ?? emptyModel()),
            );
          }
          if (mark !== undefined) {
            assert(
              cutState.point <= Math.max(0, mark),
              `point ${cutState.point} passed the replicated cursor ${mark}`,
            );
          }
        } finally {
          await cut.close();
          await whole.close();
        }
      }),
      { numRuns: 100 },
    );
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});
