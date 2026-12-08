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
  WHOLE_INSTALL_MAX_ROWS,
} from "../src/infrastructure/datastore_v3/serve_compaction_follow.ts";
import type { ServePartitionBaseOutcome } from "../src/infrastructure/datastore_v3/serve_datastore_client.ts";
import { ServeReplyTooLargeError } from "../src/infrastructure/datastore_v3/serve_upstream_errors.ts";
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

interface Serving {
  /** index rows above WHOLE_INSTALL_MAX_ROWS, so the copy reads it as hot */
  readonly hot?: ReadonlySet<string>;
  /** a difference larger than this is answered 413 */
  readonly tooLargeAbove?: number;
  readonly requests?: { count: number };
}

/** serve's own store, read in process as its routes read it */
function clientOf(
  serve: SqliteCommitStore,
  batches: boolean,
  cost: () => number,
  advance: (ms: number) => void,
  refuses: () => boolean = () => false,
  serving: Serving = {},
): ServeCompactionFollowerOptions["client"] {
  const asked = () => {
    if (serving.requests !== undefined) serving.requests.count++;
  };
  const read = async (partition: string, since?: number, limit = 1e5) => {
    const base = await serve.readBaseOfPartition("", partition, since, limit);
    if (base === "too-large" && since !== undefined) {
      throw new ServeReplyTooLargeError(413, "base/partition", 1);
    }
    if (typeof base === "string") return base;
    if (
      since !== undefined && serving.tooLargeAbove !== undefined &&
      base.entries.length + base.removed.length > serving.tooLargeAbove
    ) {
      throw new ServeReplyTooLargeError(413, "base/partition", 1);
    }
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
      partitions: (await serve.readBaseIndex("")).map((entry) =>
        serving.hot?.has(entry.partition)
          ? { ...entry, rows: WHOLE_INSTALL_MAX_ROWS + 1 + entry.rows }
          : entry
      ),
    }),
    basePartition: (partition, since, _ns, _signal, limit) => {
      asked();
      advance(cost());
      return read(partition, since, limit);
    },
    basePartitionPage: (partition, after, _ns, _signal, limit) => {
      asked();
      advance(cost());
      return serve.readBaseOfPartitionPage(
        "",
        partition,
        after,
        limit ?? 2_000,
      ) as Promise<{
        seq: number;
        entries: ObservedBaseEntry[];
        next: string | undefined;
      }>;
    },
    ...(batches
      ? {
        takesBasePartitions: () => true,
        basePartitions: async (partitions) => {
          asked();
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
    batchReadRefused: (ns) => copy.batchReadRefused(ns),
    setBatchReadRefused: (ns, refused) => copy.setBatchReadRefused(ns, refused),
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
  // each command fits one read and one install at the dearest cost
  budgets: fc.array(fc.integer({ min: 400, max: 1_000 }), {
    minLength: 1,
    maxLength: 8,
  }),
  // as slow as a far member's round trip
  costs: fc.array(fc.integer({ min: 0, max: 600 }), {
    minLength: 1,
    maxLength: 12,
  }),
  // each batch read refused, or batch install failing, in turn
  refusals: fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }),
  failures: fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }),
  // saves after a first fold the copies followed, so the second reads differences
  later: fc.integer({ min: 0, max: 20 }),
  hot: fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }),
  tooLargeAbove: fc.option(fc.integer({ min: 0, max: 40 }), { nil: undefined }),
  // serve folds a new save before these lazy commands, restarting any staging
  refolds: fc.array(fc.boolean(), { maxLength: 5 }),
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
          // one unbounded budget a pass; a pass stages one hot partition at most
          // one clock across the eager passes, so a later pass is never recently idle
          let wallEager = 0;
          const eagerly = async (
            copy: SqliteCommitStore,
            serving?: Serving,
          ) => {
            for (let pass = 0; pass < 100; pass++) {
              const report = await new ServeCompactionFollower({
                ...common,
                client: clientOf(
                  serve,
                  false,
                  free,
                  advance,
                  undefined,
                  serving,
                ),
                commitStore: storeOf(copy, free, advance),
                now: () => (wallEager += 3_600_000),
              }).follow(1e9, () => Number.MAX_SAFE_INTEGER);
              if (report.deferred === 0 && report.staged === 0) return;
            }
            throw new Error("the eager copy never finished following");
          };
          if (run.later > 0) {
            await serve.compactHistory(serve.highWaterMark().cursor);
            await eagerly(eager);
            await eagerly(lazy);
            for (let v = run.saves + 1; v <= run.saves + run.later; v++) {
              await all(
                modelCommit(v, [await savePut("a", v), versionOp("a", v)], {
                  fence: 1,
                  txnId: `save-${v}`,
                }),
              );
            }
          }
          const head = serve.highWaterMark().cursor;
          await serve.compactHistory(Math.max(1, head - run.keep));
          const partitions = (await serve.readBaseIndex("")).map((e) =>
            e.partition
          ).sort();
          // routed alike on both paths: a staged swap keeps commits a whole install drops
          const hot = new Set(
            partitions.filter((_, i) => run.hot[i % run.hot.length]),
          );
          await eagerly(eager, { hot, tooLargeAbove: run.tooLargeAbove });
          const requests = { count: 0 };

          let look = 0;
          const cost = () => run.costs[look++ % run.costs.length];
          let refusal = 0;
          let failure = 0;
          let injected = 0;
          const refuses = () => {
            const refused = run.refusals[refusal++ % run.refusals.length];
            if (refused) injected++;
            return refused;
          };
          const fails = () => {
            const failed = run.failures[failure++ % run.failures.length];
            if (failed) injected++;
            return failed;
          };
          let wall = 0;
          let commands = 0;
          let next = run.saves + run.later + 1;
          for (;;) {
            if (run.refolds[commands]) {
              await all(
                modelCommit(next, [
                  await savePut("a", next),
                  versionOp("a", next),
                ], {
                  fence: 1,
                  txnId: `save-${next}`,
                }),
              );
              next++;
              await serve.compactHistory(serve.highWaterMark().cursor);
            }
            const injectedBefore = injected;
            requests.count = 0;
            const report = await new ServeCompactionFollower({
              ...common,
              client: clientOf(serve, true, cost, advance, refuses, {
                hot,
                tooLargeAbove: run.tooLargeAbove,
                requests,
              }),
              commitStore: storeOf(lazy, cost, advance, fails),
              // never within the idle recheck, so each command asks
              now: () => (wall += 3_600_000),
            }).follow(
              run.budgets[commands % run.budgets.length],
              () => Number.MAX_SAFE_INTEGER,
            );
            commands++;
            // a command with a backlog moves it on, or asks serve nothing
            const progress = report.installed + report.staged +
              report.bootstrapped + report.refused;
            assert(
              progress > 0 || requests.count === 0 ||
                injected > injectedBefore,
              `command ${commands} spent ${requests.count} requests and made no progress: ${
                JSON.stringify(report)
              }`,
            );
            if (
              commands >= run.refolds.length &&
              report.deferred === 0 && report.installed === 0 &&
              report.staged === 0 && report.bootstrapped === 0
            ) {
              break;
            }
            assert(commands < 500, `no end after ${commands} commands`);
          }
          // the eager copy takes the folds made during the lazy loop in one pass
          await eagerly(eager, { hot, tooLargeAbove: run.tooLargeAbove });
          // the point is left out: with every commit folded it rests where the
          // last install left it, which install order alone decides
          assertEquals(copyStateOf(lazyPath), copyStateOf(eagerPath));
        } finally {
          await serve.close();
          await eager.close();
          await lazy.close();
        }
      }),
      {
        numRuns: 60,
        examples: [[{
          // every batch read refused, at a cost one budget fits only once
          saves: 1,
          leases: [1],
          keep: 0,
          budgets: [400],
          costs: [374],
          refusals: [true],
          failures: [false],
          later: 4,
          hot: [false],
          tooLargeAbove: undefined,
          refolds: [true],
        }]],
      },
    );
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});
