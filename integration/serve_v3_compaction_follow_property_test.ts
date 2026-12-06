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
import type { Commit } from "../src/domain/datastore_v3/commit.ts";
import type { ObservedBaseEntry } from "../src/domain/datastore_v3/observed_base.ts";
import { leaseOp } from "../src/domain/datastore_v3/op.ts";
import { partitionOf } from "../src/domain/datastore_v3/partition_key.ts";
import {
  modelCommit,
  savePut,
  versionOp,
} from "../src/domain/datastore_v3/v3_test_helpers.ts";
import {
  FOLLOW_COMPACTION_THRESHOLD,
  ServeCompactionFollower,
  type ServeCompactionFollowerOptions,
} from "../src/infrastructure/datastore_v3/serve_compaction_follow.ts";
import type { ServePartitionBaseOutcome } from "../src/infrastructure/datastore_v3/serve_datastore_client.ts";
import { SqliteCommitStore } from "../src/infrastructure/datastore_v3/sqlite_commit_store.ts";

function rows(path: string, sql: string): Record<string, unknown>[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare(sql).all() as Record<string, unknown>[];
  } finally {
    db.close();
  }
}

function copyStateOf(path: string): unknown {
  return {
    records: rows(
      path,
      "SELECT partition, record_key, sha256, inline FROM base_records ORDER BY partition, record_key",
    ),
    versions: rows(
      path,
      "SELECT partition, name, version, metadata FROM base_versions ORDER BY partition, name, version",
    ),
    catalog: rows(
      path,
      "SELECT partition, name, version FROM base_catalog ORDER BY partition, name, version",
    ),
    files: rows(
      path,
      "SELECT record_key, owner, present FROM base_files ORDER BY record_key",
    ),
    seqs: rows(
      path,
      "SELECT partition, seq FROM compacted_partitions ORDER BY partition",
    ),
    commits: rows(path, "SELECT partition, seq FROM commits ORDER BY cursor"),
  };
}

/** serve's own store, read in process as its routes read it */
function clientOf(
  serve: SqliteCommitStore,
  batches: boolean,
  cost: () => number,
  advance: (ms: number) => void,
  refuses: () => boolean = () => false,
): ServeCompactionFollowerOptions["client"] {
  const read = async (partition: string) => {
    const base = await serve.readBaseOfPartition("", partition, undefined, 1e5);
    if (typeof base === "string") return base;
    return {
      seq: base.seq,
      horizon: base.horizon,
      entries: base.entries as ObservedBaseEntry[],
      removed: base.removed,
    };
  };
  return {
    takesBaseDifference: () => true,
    baseIndex: async () => ({
      point: await serve.compactionPoint(),
      partitions: await serve.readBaseIndex(""),
    }),
    basePartition: (partition) => {
      advance(cost());
      return read(partition);
    },
    basePartitionPage: () => Promise.reject(new Error("no partition is hot")),
    ...(batches
      ? {
        takesBasePartitions: () => true,
        basePartitions: async (partitions) => {
          advance(cost());
          if (refuses()) throw new Error("serve refused the batch");
          const outcomes: ServePartitionBaseOutcome[] = [];
          for (const { partition } of partitions) {
            const base = await read(partition);
            outcomes.push(
              typeof base === "string"
                ? { partition, outcome: base }
                : { partition, outcome: "read", base },
            );
          }
          return outcomes;
        },
      }
      : {}),
  };
}

function storeOf(
  copy: SqliteCommitStore,
  cost: () => number,
  advance: (ms: number) => void,
  fails: () => boolean = () => false,
): ServeCompactionFollowerOptions["commitStore"] {
  return {
    basePositions: (ns) => copy.basePositions(ns),
    // past the threshold, so every command follows
    foldableCommits: () => Promise.resolve(FOLLOW_COMPACTION_THRESHOLD),
    installPartitionBase: (install) => {
      advance(cost());
      return copy.installPartitionBase(install);
    },
    installPartitionBases: (installs) => {
      for (const _ of installs) advance(cost());
      if (fails()) {
        return Promise.reject(new Error("the batch install failed"));
      }
      return copy.installPartitionBases(installs);
    },
    stagedPartition: () => copy.stagedPartition(),
    stagePartitionPage: (page) => copy.stagePartitionPage(page),
    clearStagedPartition: () => copy.clearStagedPartition(),
    installStagedPartition: (install) => copy.installStagedPartition(install),
    stagingPageLimit: (ns, p) => copy.stagingPageLimit(ns, p),
    setStagingPageLimit: (ns, p, e) => copy.setStagingPageLimit(ns, p, e),
    followState: (ns) => copy.followState(ns),
    setFollowState: (ns, at, idle) => copy.setFollowState(ns, at, idle),
  };
}

const arbRun = fc.record({
  // one partition far larger than the rest
  saves: fc.integer({ min: 1, max: 30 }),
  leases: fc.array(fc.integer({ min: 1, max: 4 }), {
    minLength: 1,
    maxLength: 6,
  }),
  keep: fc.integer({ min: 0, max: 3 }),
  // each command's budget, and the fake cost of a read and of an install
  // each command fits one read and one install at the dearest cost
  budgets: fc.array(fc.integer({ min: 400, max: 1_000 }), {
    minLength: 1,
    maxLength: 8,
  }),
  costs: fc.array(fc.integer({ min: 0, max: 150 }), {
    minLength: 1,
    maxLength: 12,
  }),
  // each batch read refused, or batch install failing, in turn
  refusals: fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }),
  failures: fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }),
});

Deno.test("ServeCompactionFollower: a copy that follows in batches across commands, at any budgets and costs, ends as one that follows eagerly in one pass (swamp-club#5451)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-follow-property-" });
  try {
    await fc.assert(
      fc.asyncProperty(arbRun, async (run) => {
        const id = crypto.randomUUID();
        const serve = SqliteCommitStore.open(join(dir, `${id}-serve.db`));
        const eagerPath = join(dir, `${id}-eager.db`);
        const lazyPath = join(dir, `${id}-lazy.db`);
        const eager = SqliteCommitStore.open(eagerPath, { follower: true });
        const lazy = SqliteCommitStore.open(lazyPath, { follower: true });
        try {
          const all = async (commit: Commit) => {
            await serve.append(commit);
            await eager.append(commit);
            await lazy.append(commit);
          };
          for (let v = 1; v <= run.saves; v++) {
            await all(
              modelCommit(v, [await savePut("a", v), versionOp("a", v)], {
                fence: 1,
                txnId: `save-${v}`,
              }),
            );
          }
          for (const [i, count] of run.leases.entries()) {
            const partition = partitionOf({
              kind: "config",
              definitionKind: "model",
              name: `z${i}`,
            });
            for (let seq = 1; seq <= count; seq++) {
              await all(
                modelCommit(seq, [leaseOp({ holder: "serve", fence: seq })], {
                  partition,
                  fence: seq,
                  txnId: `lease-${i}-${seq}`,
                }),
              );
            }
          }
          const head = serve.highWaterMark().cursor;
          await serve.compactHistory(Math.max(1, head - run.keep));

          let now = 0;
          const advance = (ms: number) => {
            now += ms;
          };
          const free = () => 0;
          const common = {
            copyDir: "unused",
            namespace: "",
            tryLockCopy: () => Promise.resolve(() => Promise.resolve()),
            clock: () => now,
            readModelRebuilding: () => false,
          };
          await new ServeCompactionFollower({
            ...common,
            client: clientOf(serve, false, free, advance),
            commitStore: storeOf(eager, free, advance),
            now: () => 0,
          }).follow(1e9, () => Number.MAX_SAFE_INTEGER);

          let look = 0;
          const cost = () => run.costs[look++ % run.costs.length];
          let refusal = 0;
          let failure = 0;
          const refuses = () => run.refusals[refusal++ % run.refusals.length];
          const fails = () => run.failures[failure++ % run.failures.length];
          let wall = 0;
          let commands = 0;
          for (;;) {
            const report = await new ServeCompactionFollower({
              ...common,
              client: clientOf(serve, true, cost, advance, refuses),
              commitStore: storeOf(lazy, cost, advance, fails),
              // never within the idle recheck, so each command asks
              now: () => (wall += 3_600_000),
            }).follow(
              run.budgets[commands % run.budgets.length],
              () => Number.MAX_SAFE_INTEGER,
            );
            commands++;
            if (report.deferred === 0 && report.installed === 0) break;
            assert(commands < 500, `no end after ${commands} commands`);
          }
          // the point is left out: with every commit folded it stays where the
          // last install left it, which install order decides alike on both paths
          assertEquals(copyStateOf(lazyPath), copyStateOf(eagerPath));
        } finally {
          await serve.close();
          await eager.close();
          await lazy.close();
        }
      }),
      { numRuns: 60 },
    );
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});
