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
import type { BaseIndexEntry } from "../../domain/datastore_v3/commit_store.ts";
import type {
  PartitionBaseInstall,
  PartitionInstallOutcome,
} from "./sqlite_commit_store.ts";
import {
  FOLLOW_COMPACTION_THRESHOLD,
  followEachWithin,
  IDLE_RECHECK_MS,
  ServeCompactionFollower,
  type ServeCompactionFollowerOptions,
  WHOLE_INSTALL_MAX_ROWS,
} from "./serve_compaction_follow.ts";
import type { ServePartitionBase } from "./serve_datastore_client.ts";
import { LockTimeoutError } from "../../domain/datastore/distributed_lock.ts";
import { V3WriterBusyError } from "./v3_writer_lock.ts";
import {
  ServeReplyTooLargeError,
  ServeUpstreamError,
} from "./serve_upstream_errors.ts";
import {
  findSpan,
  isChildOf,
  withCapturedSpans,
} from "../tracing/span_test_helpers.ts";

interface Fixture {
  feature?: () => boolean;
  foldable?: number;
  partitions: BaseIndexEntry[];
  positions?: Map<string, { compacted: number; source?: number }>;
  /** milliseconds the fake clock advances per install */
  installMs?: number;
  busy?: boolean;
  reads?: Map<string, ServePartitionBase | "gone" | "too-large">;
  /** pages a hot partition's whole base comes in */
  pages?: number;
  /** milliseconds the fake clock advances per staged page */
  pageMs?: number;
  /** milliseconds the fake clock advances per partition fetch */
  fetchMs?: number;
  /** the staged swap throws, as a refused install does */
  swapRefused?: boolean;
  /** staged rows each page adds */
  rowsPerPage?: number;
  /** a page fetch that fails this way */
  pageError?: () => Error;
  /** a difference read fails */
  differenceThrows?: boolean;
  differenceError?: () => Error;
  /** the copy's owner index: whether ensuring it builds it */
  ensureOwnerIndex?: () => Promise<boolean>;
  /** this partition's install throws, as one that fails its checks does */
  installRefuses?: (partition: string) => boolean;
  /** serve's seq on each staging page, as a fold moves it */
  pageSeq?: () => number;
  /** a difference of this partition is answered 413, after the fetch's cost */
  differenceTooLarge?: (partition: string) => boolean;
  /** a page of this size cannot arrive within the budget */
  pageAborts?: (limit: number) => boolean;
  /** milliseconds the fake clock advances while the base index arrives */
  indexMs?: number;
  /** real milliseconds the base index takes, abandoned when its signal aborts */
  indexDelayMs?: number;
  indexError?: () => Error;
  baseIndexDeadlineMs?: number;
  rebuilding?: () => boolean;
  /** serve takes base-partitions, at these fake costs */
  batch?: {
    readonly takes?: () => boolean;
    /** milliseconds the fake clock advances per batch read */
    readonly readMs?: number;
    /** milliseconds the fake clock advances per partition a batch installs */
    readonly installMs?: number;
    /** the batch install throws, as a racing compaction makes it */
    readonly installFails?: boolean;
    /** milliseconds the fake clock advances per row a batch installs */
    readonly installMsPerRow?: number;
    /** the batch read throws, after its cost, as a stale follower's refusal does */
    readonly readFails?: boolean | (() => boolean);
    /** real milliseconds a batch read takes, abandoned when its signal aborts */
    readonly readDelayMs?: number;
  };
}

function delayed(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function entry(
  partition: string,
  rows: number,
  options: Partial<BaseIndexEntry> = {},
): BaseIndexEntry {
  return {
    partition,
    seq: 10,
    rows,
    horizon: 0,
    contested: false,
    ...options,
  };
}

function follower(fixture: Fixture) {
  let now = 0;
  let wallNow = 1_000_000;
  const installs: PartitionBaseInstall[] = [];
  const asked: { partition: string; since?: number }[] = [];
  let released = 0;
  let staging:
    | {
      partition: string;
      seq: number;
      next?: string;
      complete: boolean;
      rows: number;
    }
    | undefined;
  const swapped: string[] = [];
  const pageLimits = new Map<string, number>();
  const limits: (number | undefined)[] = [];
  let followState: { checkedAt: number; idle: boolean } | undefined;
  let batchRefused = false;
  const pagesAsked: number[] = [];
  const batches: number[] = [];
  const batchInstallMs: number[] = [];
  const positionsNow = new Map(fixture.positions ?? []);
  let indexAsked = 0;
  const options: ServeCompactionFollowerOptions = {
    client: {
      takesBaseDifference: fixture.feature ?? (() => true),
      baseIndex: async (signal) => {
        indexAsked++;
        if (fixture.indexError !== undefined) throw fixture.indexError();
        if (fixture.indexDelayMs !== undefined) {
          await delayed(fixture.indexDelayMs, signal);
        }
        now += fixture.indexMs ?? 0;
        return { point: 10, partitions: fixture.partitions };
      },
      basePartition: (partition, since, _ns, _signal, limit) => {
        asked.push({ partition, ...(since === undefined ? {} : { since }) });
        limits.push(limit);
        if (fixture.differenceThrows && since !== undefined) {
          return Promise.reject(
            fixture.differenceError?.() ?? new Error("connection reset"),
          );
        }
        now += fixture.fetchMs ?? 0;
        if (since !== undefined && fixture.differenceTooLarge?.(partition)) {
          return Promise.reject(
            new ServeReplyTooLargeError(
              413,
              "base/partition",
              64 * 1024 * 1024,
            ),
          );
        }
        return Promise.resolve(
          fixture.reads?.get(partition) ??
            { seq: 10, horizon: 0, entries: [], removed: [] },
        );
      },
      ...(fixture.batch === undefined ? {} : {
        takesBasePartitions: fixture.batch.takes ?? (() => true),
        basePartitions: async (partitions, _ns, signal) => {
          batches.push(partitions.length);
          if (fixture.batch?.readDelayMs !== undefined) {
            await delayed(fixture.batch.readDelayMs, signal);
          }
          now += fixture.batch?.readMs ?? 0;
          const fails = fixture.batch?.readFails;
          if (typeof fails === "function" ? fails() : fails) {
            throw new ServeUpstreamError(503, "not_leader", "a stale follower");
          }
          return partitions.map(({ partition }) => ({
            partition,
            outcome: "read" as const,
            base: { seq: 10, horizon: 0, entries: [], removed: [] },
          }));
        },
      }),
      basePartitionPage: (_partition, after, _ns, signal, limit) => {
        pagesAsked.push(limit ?? 0);
        if (fixture.pageError !== undefined) {
          return Promise.reject(fixture.pageError());
        }
        if (fixture.pageAborts?.(limit ?? 0)) {
          return Promise.reject(signal.reason ?? new Error("aborted"));
        }
        const page = after === undefined ? 1 : Number(after);
        now += fixture.pageMs ?? 1;
        return Promise.resolve({
          seq: fixture.pageSeq?.() ?? 10,
          entries: [],
          next: page < (fixture.pages ?? 1) ? String(page + 1) : undefined,
        });
      },
    },
    commitStore: {
      foldableCommits: () =>
        Promise.resolve(fixture.foldable ?? FOLLOW_COMPACTION_THRESHOLD),
      basePositions: () => Promise.resolve(positionsNow),
      ...(fixture.batch === undefined ? {} : {
        installPartitionBases: (
          many: readonly PartitionBaseInstall[],
        ): Promise<PartitionInstallOutcome[]> => {
          if (fixture.batch?.installFails) {
            return Promise.reject(
              new Error("the compaction point moved during the install"),
            );
          }
          const rowsOf = (partition: string) =>
            fixture.partitions.find((p) => p.partition === partition)?.rows ??
              0;
          const spent = (fixture.batch?.installMs ?? 1) * many.length +
            many.reduce(
              (sum, one) =>
                sum + rowsOf(one.partition) *
                  (fixture.batch?.installMsPerRow ?? 0),
              0,
            );
          batchInstallMs.push(spent);
          now += spent;
          installs.push(...many);
          return Promise.resolve(many.map(() => ({
            kind: "installed" as const,
            rows: 1,
            commitsRemoved: 1,
          })));
        },
      }),
      installPartitionBase: (
        install,
      ): Promise<PartitionInstallOutcome> => {
        if (fixture.installRefuses?.(install.partition)) {
          return Promise.reject(new Error("chunk counts drifted"));
        }
        installs.push(install);
        now += fixture.installMs ?? 1;
        return Promise.resolve({
          kind: "installed",
          rows: 1,
          commitsRemoved: 1,
        });
      },
      stagedPartition: () =>
        Promise.resolve(
          staging === undefined ? undefined : { namespace: "", ...staging },
        ),
      stagePartitionPage: (page) => {
        staging = {
          partition: page.partition,
          seq: page.seq,
          ...(page.next === undefined ? {} : { next: page.next }),
          complete: page.next === undefined,
          rows: (staging?.rows ?? 0) + (fixture.rowsPerPage ?? 1),
        };
        return Promise.resolve();
      },
      followState: () => Promise.resolve(followState),
      setFollowState: (_ns, checkedAt, idle) => {
        followState = { checkedAt, idle };
        return Promise.resolve();
      },
      batchReadRefused: () => Promise.resolve(batchRefused),
      setBatchReadRefused: (_ns, refused) => {
        batchRefused = refused;
        return Promise.resolve();
      },
      stagingPageLimit: (_ns, partition) =>
        Promise.resolve(pageLimits.get(partition)),
      setStagingPageLimit: (_ns, partition, entries) => {
        if (entries === undefined) pageLimits.delete(partition);
        else pageLimits.set(partition, entries);
        return Promise.resolve();
      },
      clearStagedPartition: () => {
        staging = undefined;
        return Promise.resolve();
      },
      installStagedPartition: () => {
        if (fixture.swapRefused) {
          return Promise.reject(new Error("chunk counts drifted"));
        }
        swapped.push(staging!.partition);
        staging = undefined;
        return Promise.resolve({
          kind: "installed" as const,
          rows: 1,
          commitsRemoved: 0,
        });
      },
    },
    copyDir: "unused",
    namespace: "",
    tryLockCopy: () =>
      fixture.busy
        ? Promise.reject(
          new V3WriterBusyError("copy", new LockTimeoutError("copy", null, 0)),
        )
        : Promise.resolve(() => {
          released++;
          return Promise.resolve();
        }),
    clock: () => now,
    now: () => wallNow,
    ...(fixture.baseIndexDeadlineMs === undefined
      ? {}
      : { baseIndexDeadlineMs: fixture.baseIndexDeadlineMs }),
    readModelRebuilding: fixture.rebuilding ?? (() => false),
    ...(fixture.ensureOwnerIndex === undefined
      ? {}
      : { ensureOwnerIndex: fixture.ensureOwnerIndex }),
  };
  return {
    follower: new ServeCompactionFollower(options),
    indexAsked: () => indexAsked,
    installs,
    asked,
    released: () => released,
    swapped,
    staging: () => staging,
    pageLimits,
    pagesAsked,
    limits,
    batches,
    batchInstallMs,
    batchRefused: () => batchRefused,
    seeInstalled: (installed: readonly string[]) => {
      for (const partition of installed) {
        positionsNow.set(partition, { compacted: 10 });
      }
    },
    seeStaging: (value: typeof staging) => {
      staging = value;
    },
    advanceWall: (ms: number) => {
      wallNow += ms;
    },
  };
}

Deno.test("ServeCompactionFollower.follow: does nothing against a serve that does not name base-difference", async () => {
  const { follower: f, installs } = follower({
    feature: () => false,
    partitions: [entry("p", 1)],
  });
  assertEquals((await f.follow(1_000, () => 0)).outcome, "no-feature");
  assertEquals(installs, []);
});

Deno.test("ServeCompactionFollower.follow: does nothing below the foldable-commit threshold", async () => {
  const { follower: f, installs } = follower({
    foldable: FOLLOW_COMPACTION_THRESHOLD - 1,
    partitions: [entry("p", 1)],
  });
  assertEquals((await f.follow(1_000, () => 0)).outcome, "below-threshold");
  assertEquals(installs, []);
});

Deno.test("ServeCompactionFollower.follow: skips when another process holds the copy", async () => {
  const { follower: f, installs } = follower({
    busy: true,
    partitions: [entry("p", 1)],
  });
  assertEquals((await f.follow(1_000, () => 0)).outcome, "busy");
  assertEquals(installs, []);
});

Deno.test("ServeCompactionFollower.follow: installs small partitions whole and hot ones by difference from their serve seq, and releases the lock", async () => {
  const hot = WHOLE_INSTALL_MAX_ROWS + 1;
  const { follower: f, installs, asked, released } = follower({
    partitions: [
      entry("small", 4),
      entry("hot", hot),
      entry("current", 4, { seq: 5 }),
    ],
    positions: new Map([
      ["hot", { compacted: 7, source: 7 }],
      ["current", { compacted: 5, source: 5 }],
    ]),
  });
  const report = await f.follow(1_000, () => 42);
  assertEquals(report.installed, 2);
  assertEquals(
    installs.map((i) => [i.partition, i.mode, i.readModelCursor]),
    [["small", "whole", 42], ["hot", "difference", 42]],
  );
  assertEquals(asked, [{ partition: "small" }, { partition: "hot", since: 7 }]);
  assertEquals(released(), 1);
});

Deno.test("ServeCompactionFollower.follow: never installs a contested partition, and stages a hot partition with no serve-sourced base before swapping it in whole", async () => {
  const hot = WHOLE_INSTALL_MAX_ROWS + 1;
  const { follower: f, installs, swapped } = follower({
    partitions: [
      entry("hot-no-source", hot),
      entry("contested", 4, { contested: true }),
      entry("hot-past-horizon", hot, { horizon: 9 }),
    ],
    positions: new Map([["hot-past-horizon", { compacted: 7, source: 7 }]]),
    pages: 3,
  });
  const report = await f.follow(1_000, () => 0);
  assertEquals(installs, []);
  assertEquals(swapped, ["hot-no-source"]);
  assertEquals([report.staged, report.bootstrapped], [3, 1]);
  // the hot one waiting its turn to be staged; the contested one waits for a full load
  assertEquals([report.deferred, report.waiting], [1, 1]);
});

Deno.test("ServeCompactionFollower.follow: a hot partition's staging resumes in the next command where the budget left it", async () => {
  const hot = WHOLE_INSTALL_MAX_ROWS + 1;
  const run = follower({
    partitions: [entry("hot", hot)],
    pages: 40,
    pageMs: 60,
  });
  const first = await run.follower.follow(200, () => 0);
  assertEquals(first.bootstrapped, 0);
  assertEquals(run.staging()?.complete, false);
  let total = first.staged;
  for (let i = 0; i < 10 && run.swapped.length === 0; i++) {
    total += (await run.follower.follow(1_000, () => 0)).staged;
  }
  assertEquals(run.swapped, ["hot"]);
  assertEquals(total, 40);
});

Deno.test("ServeCompactionFollower.follow: stops between partitions when the budget is spent, deferring the rest", async () => {
  const { follower: f, installs } = follower({
    partitions: [entry("a", 1), entry("b", 1), entry("c", 1), entry("d", 1)],
    installMs: 300,
  });
  const report = await f.follow(1_000, () => 0);
  assertEquals(installs.length, report.installed);
  assertEquals(report.installed + report.deferred, 4);
  assertEquals(report.installed < 4, true);
});

Deno.test("ServeCompactionFollower.follow: stops when a takeover to an older serve withdraws the feature mid-run", async () => {
  let calls = 0;
  const { follower: f, installs } = follower({
    // the first check opens the run, the next allows one partition
    feature: () => ++calls <= 2,
    partitions: [entry("a", 1), entry("b", 1), entry("c", 1)],
  });
  const report = await f.follow(1_000, () => 0);
  assertEquals(installs.length, 1);
  assertEquals(report.deferred, 2);
});

Deno.test("ServeCompactionFollower.follow: a partition whose difference serve forgot, or that is too large, is staged instead, never deferred for good", async () => {
  const hot = WHOLE_INSTALL_MAX_ROWS + 1;
  const { follower: f, installs, swapped } = follower({
    partitions: [entry("gone", hot), entry("big", hot)],
    positions: new Map([
      ["gone", { compacted: 7, source: 7 }],
      ["big", { compacted: 7, source: 7 }],
    ]),
    reads: new Map<string, ServePartitionBase | "gone" | "too-large">([
      ["gone", "gone"],
      ["big", "too-large"],
    ]),
  });
  const report = await f.follow(1_000, () => 0);
  assertEquals(installs, []);
  // one staged at a time: the other waits its turn
  assertEquals(swapped, ["gone"]);
  assertEquals(report.deferred, 1);
});

Deno.test("ServeCompactionFollower.follow: a difference that no longer fits once its fetch has taken its time is installed past the budget, and the next is left for the next command (swamp-club#5451)", async () => {
  const hot = WHOLE_INSTALL_MAX_ROWS + 1;
  const removed = Array.from({ length: 2_000 }, (_, i) => ({
    section: "record" as const,
    key: `k${i}`,
  }));
  const { follower: f, installs, asked } = follower({
    partitions: [entry("hot", hot), entry("hotter", hot + 1)],
    positions: new Map([
      ["hot", { compacted: 7, source: 7 }],
      ["hotter", { compacted: 7, source: 7 }],
    ]),
    reads: new Map([["hot", { seq: 10, horizon: 0, entries: [], removed }]]),
    fetchMs: 900,
  });
  const report = await f.follow(1_000, () => 0);
  assertEquals(installs.map((install) => install.partition), ["hot"]);
  assertEquals(asked.map((one) => one.partition), ["hot"]);
  assertEquals(report.deferred, 1);
});

Deno.test("ServeCompactionFollower.follow: a difference too large for any one command's budget is staged instead", async () => {
  const hot = WHOLE_INSTALL_MAX_ROWS + 1;
  const removed = Array.from({ length: 40_000 }, (_, i) => ({
    section: "record" as const,
    key: `k${i}`,
  }));
  const { follower: f, installs, swapped } = follower({
    partitions: [entry("hot", hot)],
    positions: new Map([["hot", { compacted: 7, source: 7 }]]),
    reads: new Map([["hot", { seq: 10, horizon: 0, entries: [], removed }]]),
  });
  await f.follow(1_000, () => 0);
  assertEquals(installs, []);
  assertEquals(swapped, ["hot"]);
});

Deno.test("ServeCompactionFollower.follow: a staged swap that is refused clears its staging, so it never blocks the next partition", async () => {
  const hot = WHOLE_INSTALL_MAX_ROWS + 1;
  const run = follower({
    partitions: [entry("hot", hot)],
    swapRefused: true,
  });
  const report = await run.follower.follow(1_000, () => 0);
  assertEquals(report.refused, 1);
  assertEquals(run.staging(), undefined);
});

Deno.test("followEachWithin: shares one budget across serve-mode copies, skips the rest, and goes on past a failing one", async () => {
  let now = 0;
  const calls: [string, number][] = [];
  const handle = (path: string, spend: number, fail = false) => ({
    datastorePath: path,
    followServeCompaction: (budget: number) => {
      calls.push([path, budget]);
      now += spend;
      return fail ? Promise.reject(new Error("boom")) : Promise.resolve();
    },
  });
  const errors: string[] = [];
  await followEachWithin(
    [
      handle("solo", 0),
      handle("offline", 0),
      handle("failing", 300, true),
      handle("first", 400),
      { datastorePath: "no-serve-client" },
      handle("second", 400),
      handle("after-budget", 0),
    ],
    1_000,
    {
      followsServe: (path) => path !== "solo",
      offline: (path) => path === "offline",
      clock: () => now,
      onError: (path) => errors.push(path),
    },
  );
  assertEquals(calls, [["failing", 1_000], ["first", 700], ["second", 300]]);
  assertEquals(errors, ["failing"]);
});

Deno.test("ServeCompactionFollower.follow: each staged page, swap and install has its own span naming its partition and rows, under the command's follow span", async () => {
  await withCapturedSpans(async (spans) => {
    const hot = WHOLE_INSTALL_MAX_ROWS + 1;
    const { follower: f } = follower({
      partitions: [entry("small", 4), entry("hot", hot)],
      pages: 2,
    });
    await f.follow(1_000, () => 0);
    const attrs = (name: string) =>
      spans.filter((s) => s.name === name).map((s) => [
        s.attributes["swamp.datastore.v3.follow.partition"],
        s.attributes["swamp.datastore.v3.follow.rows"],
      ]);
    assertEquals(attrs("swamp.datastore.v3.follow.install"), [["small", 0]]);
    assertEquals(attrs("swamp.datastore.v3.follow.stage_page"), [
      ["hot", 0],
      ["hot", 0],
    ]);
    assertEquals(attrs("swamp.datastore.v3.follow.swap"), [["hot", 2]]);
    const parent = findSpan(spans, "swamp.datastore.v3.follow_compaction");
    for (
      const child of spans.filter((s) =>
        s.name.startsWith("swamp.datastore.v3.follow.")
      )
    ) {
      assertEquals(isChildOf(child, parent), true);
    }
  });
});

Deno.test("ServeCompactionFollower.follow: a staging page too big to arrive within a budget is halved for the next command, and forgotten once swapped in", async () => {
  const hot = WHOLE_INSTALL_MAX_ROWS + 1;
  let aborting = true;
  const run = follower({
    partitions: [entry("hot", hot)],
    pageAborts: (limit) => aborting && limit > 500,
  });
  await run.follower.follow(1_000, () => 0);
  await run.follower.follow(1_000, () => 0);
  assertEquals(run.pageLimits.get("hot"), 500);
  aborting = false;
  await run.follower.follow(1_000, () => 0);
  assertEquals(run.swapped, ["hot"]);
  assertEquals(run.pageLimits.has("hot"), false);
});

Deno.test("ServeCompactionFollower.follow: a staging left behind is cleared once no partition needs one", async () => {
  const run = follower({ partitions: [entry("small", 4)] });
  run.seeStaging({
    partition: "gone-hot",
    seq: 3,
    complete: true,
    rows: 10,
  });
  await run.follower.follow(1_000, () => 0);
  assertEquals(run.staging(), undefined);
  assertEquals(run.swapped, []);
});

Deno.test("ServeCompactionFollower.follow: a difference is asked for with a row limit, and a passing failure to read it keeps the difference path", async () => {
  const hot = WHOLE_INSTALL_MAX_ROWS + 1;
  const run = follower({
    partitions: [entry("hot", hot)],
    positions: new Map([["hot", { compacted: 7, source: 7 }]]),
    differenceThrows: true,
  });
  const report = await run.follower.follow(1_000, () => 0);
  assertEquals(typeof run.limits[0], "number");
  assertEquals(report.refused, 1);
  assertEquals(run.swapped, []);
  assertEquals(run.staging(), undefined);
});

Deno.test("ServeCompactionFollower.follow: a staging whose swap no budget could fit is refused and cleared, and the next hot partition gets its turn", async () => {
  const hot = WHOLE_INSTALL_MAX_ROWS + 1;
  const run = follower({
    partitions: [entry("huge", hot), entry("next", hot)],
    rowsPerPage: 400_000,
  });
  const first = await run.follower.follow(1_000, () => 0);
  assertEquals(first.refused, 1);
  assertEquals(run.staging(), undefined);
  assertEquals(run.swapped, []);
  assertEquals(run.pageLimits.get("huge"), 0);
  assertEquals(run.pageLimits.has("next"), false);
  // the refused one is skipped, so the next one is staged (and, as big, refused too)
  const second = await run.follower.follow(1_000, () => 0);
  assertEquals(second.staged, 1);
  assertEquals(run.pageLimits.get("next"), 0);
});

Deno.test("ServeCompactionFollower.follow: serve refusing a staging page clears the staging, rather than asking for the same page forever", async () => {
  const hot = WHOLE_INSTALL_MAX_ROWS + 1;
  const run = follower({
    partitions: [entry("hot", hot)],
    pageError: () =>
      new ServeUpstreamError(
        400,
        "invalid_request",
        "after must be the next token of a page",
      ),
  });
  run.seeStaging({
    partition: "hot",
    seq: 10,
    next: "7",
    complete: false,
    rows: 3,
  });
  const report = await run.follower.follow(1_000, () => 0);
  assertEquals(report.refused, 1);
  assertEquals(run.staging(), undefined);
});

Deno.test("ServeCompactionFollower.follow: a page that fails with little of the budget left keeps its size", async () => {
  const hot = WHOLE_INSTALL_MAX_ROWS + 1;
  const run = follower({
    partitions: [entry("small", 4), entry("hot", hot)],
    // the small install spends most of the budget first
    installMs: 700,
    pageError: () => new Error("budget ran out"),
  });
  await run.follower.follow(1_000, () => 0);
  assertEquals(run.pageLimits.has("hot"), false);
});

Deno.test("ServeCompactionFollower.follow: an index that showed nothing to do is not asked again for ten minutes", async () => {
  const run = follower({
    partitions: [entry("current", 4, { seq: 5 })],
    positions: new Map([["current", { compacted: 5, source: 5 }]]),
  });
  assertEquals((await run.follower.follow(1_000, () => 0)).outcome, "followed");
  assertEquals(
    (await run.follower.follow(1_000, () => 0)).outcome,
    "recently-idle",
  );
  run.advanceWall(IDLE_RECHECK_MS);
  assertEquals((await run.follower.follow(1_000, () => 0)).outcome, "followed");
});

Deno.test("ServeCompactionFollower.follow: a copy with work left, or a staging under way, asks the index every command", async () => {
  const hot = WHOLE_INSTALL_MAX_ROWS + 1;
  const run = follower({
    partitions: [entry("hot", hot)],
    pages: 40,
    pageMs: 60,
  });
  await run.follower.follow(200, () => 0);
  assertEquals(run.staging()?.complete, false);
  assertEquals((await run.follower.follow(1_000, () => 0)).outcome, "followed");
});

Deno.test("ServeCompactionFollower.follow: a swap that only misses a shared budget's remainder is deferred, never marked too big", async () => {
  const hot = WHOLE_INSTALL_MAX_ROWS + 1;
  const run = follower({ partitions: [entry("hot", hot)] });
  run.seeStaging({ partition: "hot", seq: 10, complete: true, rows: 40_000 });
  const report = await run.follower.follow(100, () => 0);
  assertEquals(report.deferred >= 1, true);
  assertEquals(run.pageLimits.has("hot"), false);
  assertEquals(run.staging()?.complete, true);
});

Deno.test("ServeCompactionFollower.follow: a difference too many bytes for one budget is staged instead", async () => {
  const hot = WHOLE_INSTALL_MAX_ROWS + 1;
  const run = follower({
    partitions: [entry("hot", hot)],
    positions: new Map([["hot", { compacted: 7, source: 7 }]]),
    differenceThrows: true,
    differenceError: () =>
      new ServeReplyTooLargeError(200, "base/partition", 64 * 1024 * 1024),
  });
  await run.follower.follow(1_000, () => 0);
  assertEquals(run.swapped, ["hot"]);
});

Deno.test("ServeCompactionFollower.follow: an index that takes the whole install budget to arrive still leaves the budget for installs", async () => {
  const run = follower({
    partitions: [entry("small", 4)],
    indexMs: 5_000,
  });
  const report = await run.follower.follow(1_000, () => 0);
  assertEquals(report.installed, 1);
  assertEquals(run.installs.length, 1);
});

Deno.test("ServeCompactionFollower.follow: an index slower than the install budget is waited for up to its own deadline", async () => {
  const run = follower({
    partitions: [entry("small", 4)],
    indexDelayMs: 400,
    baseIndexDeadlineMs: 2_000,
  });
  const report = await run.follower.follow(200, () => 0);
  assertEquals(report.outcome, "followed");
  assertEquals(report.installed, 1);
});

Deno.test("ServeCompactionFollower.follow: an index past its deadline, or failing, is recorded as checked, so the next ten minutes do not ask again", async () => {
  for (
    const fixture of [
      { indexDelayMs: 2_000, baseIndexDeadlineMs: 30 },
      { indexError: () => new Error("connection reset") },
    ]
  ) {
    const run = follower({ partitions: [entry("small", 4)], ...fixture });
    assertEquals(
      (await run.follower.follow(1_000, () => 0)).outcome,
      "index-unavailable",
    );
    assertEquals(run.released(), 1, "the copy's lock is released");
    assertEquals(
      (await run.follower.follow(1_000, () => 0)).outcome,
      "recently-idle",
    );
    assertEquals(run.indexAsked(), 1);
    run.advanceWall(IDLE_RECHECK_MS);
    await run.follower.follow(1_000, () => 0).catch(() => undefined);
    assertEquals(run.indexAsked(), 2, "asked again after ten minutes");
  }
});

Deno.test("ServeCompactionFollower.follow: installs nothing, and asks serve nothing, while the read model is rebuilding", async () => {
  let rebuilding = true;
  const run = follower({
    partitions: [entry("small", 4)],
    rebuilding: () => rebuilding,
  });
  assertEquals(
    (await run.follower.follow(1_000, () => 0)).outcome,
    "rebuilding",
  );
  assertEquals(run.indexAsked(), 0);
  assertEquals(run.installs.length, 0);
  assertEquals(run.released(), 0, "the copy's lock was never taken");
  rebuilding = false;
  assertEquals((await run.follower.follow(1_000, () => 0)).installed, 1);
});

Deno.test("ServeCompactionFollower.follow: against a serve that takes base-partitions, a backlog of small partitions is read many to a request and installed together, far more within one budget (swamp-club#5451)", async () => {
  const partitions = Array.from(
    { length: 300 },
    (_, i) => entry(`p${String(i).padStart(3, "0")}`, 9),
  );
  // a slow round trip and a slow install, so one budget fits only a few
  const single = follower({ partitions, fetchMs: 200, installMs: 130 });
  const one = await single.follower.follow(1_000, () => 0);
  const batched = follower({
    partitions,
    fetchMs: 200,
    installMs: 130,
    batch: { readMs: 200, installMs: 2 },
  });
  const many = await batched.follower.follow(1_000, () => 0);
  assert(one.installed <= 4, JSON.stringify(one));
  // a first batch of 4 measures; each next grows at most fourfold, as the
  // budget left fits
  assertEquals(batched.batches, [4, 16, 64, 16]);
  assertEquals(many.installed, 100, JSON.stringify(many));
  assertEquals(many.deferred, 200);
  assertEquals(batched.asked, [], "no partition is read alone");
  let commands = 1;
  for (let left = many.deferred; left > 0; commands++) {
    batched.seeInstalled(batched.installs.map((i) => i.partition));
    left = (await batched.follower.follow(1_000, () => 0)).deferred;
  }
  assertEquals(commands, 3, "the backlog clears in three commands");
  assertEquals(new Set(batched.installs.map((i) => i.partition)).size, 300);
});

Deno.test("ServeCompactionFollower.follow: a serve that does not take base-partitions is read one partition at a time, as before (swamp-club#5451)", async () => {
  const f = follower({
    partitions: [entry("a", 1), entry("b", 1)],
    batch: { takes: () => false },
  });
  const report = await f.follower.follow(1_000, () => 0);
  assertEquals(report.installed, 2);
  assertEquals(f.batches, []);
  assertEquals(f.asked.map((a) => a.partition).sort(), ["a", "b"]);
});

Deno.test("ServeCompactionFollower.follow: a batch whose install fails is installed one partition at a time in the same command, from the reads it already made (swamp-club#5451)", async () => {
  const f = follower({
    partitions: [entry("a", 1), entry("b", 1), entry("c", 1)],
    batch: { installFails: true },
  });
  const report = await f.follower.follow(1_000, () => 0);
  assertEquals(f.batches, [3]);
  assertEquals(report.installed, 3, JSON.stringify(report));
  assertEquals(f.installs.map((i) => i.partition).sort(), ["a", "b", "c"]);
  assertEquals(f.asked, []);
});

Deno.test("ServeCompactionFollower.follow: one partition whose install is refused fails its batch, and is refused alone while the rest install (swamp-club#5451)", async () => {
  const f = follower({
    partitions: [entry("a", 1), entry("b", 1), entry("c", 1)],
    batch: { installFails: true },
    installRefuses: (partition) => partition === "b",
  });
  const report = await f.follower.follow(1_000, () => 0);
  assertEquals(f.installs.map((i) => i.partition).sort(), ["a", "c"]);
  assertEquals(report.refused, 1);
  assertEquals(f.asked, []);
});

Deno.test("ServeCompactionFollower.follow: a batch is sized by its partitions' rows, so a batch of large ones stays within the budget the small ones measured (swamp-club#5451)", async () => {
  // four tiny partitions measure a cheap install, then the large ones follow
  const partitions = [
    ...Array.from({ length: 4 }, (_, i) => entry(`a${i}`, 1)),
    ...Array.from(
      { length: 300 },
      (_, i) => entry(`b${String(i).padStart(3, "0")}`, WHOLE_INSTALL_MAX_ROWS),
    ),
  ];
  const f = follower({
    partitions,
    batch: { readMs: 10, installMs: 0, installMsPerRow: 0.2 },
  });
  const report = await f.follower.follow(1_000, () => 0);
  // no batch holds more than the budget left can take
  assert(
    f.batchInstallMs.every((ms) => ms <= 1_000),
    JSON.stringify(f.batchInstallMs),
  );
  assert(report.budgetUsedMs <= 1_000 + 200, JSON.stringify(report));
});

Deno.test("ServeCompactionFollower.follow: a batch read serve refuses ends the batches, and the rest are read one at a time (swamp-club#5451)", async () => {
  const f = follower({
    partitions: [entry("a", 1), entry("b", 1), entry("c", 1)],
    batch: { readFails: true },
  });
  const report = await f.follower.follow(1_000, () => 0);
  assertEquals(f.batches, [3]);
  assertEquals(report.installed, 3, JSON.stringify(report));
  assertEquals(report.refused, 0);
  assertEquals(f.asked.map((a) => a.partition).sort(), ["a", "b", "c"]);
});

Deno.test("ServeCompactionFollower.follow: a serve that refuses every batch read at nearly a whole budget is read one at a time every other command, so the backlog still clears (swamp-club#5489)", async () => {
  const f = follower({
    partitions: [entry("a", 1), entry("b", 1), entry("c", 1)],
    // a refused batch leaves too little for even one partition in its command
    batch: { readFails: true, readMs: 980 },
    fetchMs: 980,
  });
  const installed: number[] = [];
  for (let command = 1; f.installs.length < 3; command++) {
    assert(command <= 6, `${f.installs.length} installed after 6 commands`);
    const report = await f.follower.follow(1_000, () => 0);
    installed.push(report.installed);
    assertEquals(f.batchRefused(), command % 2 === 1, `command ${command}`);
    f.seeInstalled(f.installs.map((i) => i.partition));
  }
  assertEquals(installed, [0, 1, 0, 1, 0, 1]);
  assertEquals(f.batches, [3, 2, 1]);
  assertEquals(f.asked.map((a) => a.partition), ["a", "b", "c"]);
});

Deno.test("ServeCompactionFollower.follow: a serve that refused one batch read is batched again after one command read one at a time (swamp-club#5489)", async () => {
  let refusals = 1;
  const f = follower({
    partitions: [entry("a", 1), entry("b", 1), entry("c", 1)],
    batch: { readFails: () => refusals-- > 0, readMs: 980 },
    fetchMs: 980,
  });
  assertEquals((await f.follower.follow(1_000, () => 0)).installed, 0);
  assert(f.batchRefused());
  assertEquals((await f.follower.follow(1_000, () => 0)).installed, 1);
  assert(!f.batchRefused());
  f.seeInstalled(f.installs.map((i) => i.partition));
  assertEquals((await f.follower.follow(1_000, () => 0)).installed, 2);
  assertEquals(f.batches, [3, 2]);
  assertEquals(f.asked.map((a) => a.partition), ["a"]);
  assert(!f.batchRefused());
});

Deno.test("ServeCompactionFollower.follow: a batch read the budget cuts short is not a refusal, so the next command batches again (swamp-club#5489)", async () => {
  const f = follower({
    partitions: [entry("a", 1), entry("b", 1)],
    batch: { readDelayMs: 1_000 },
  });
  // room for a batch's estimate, never for its real read
  const report = await f.follower.follow(100, () => 0);
  assertEquals(report.installed, 0);
  assertEquals(report.deferred, 2);
  assert(!f.batchRefused());
  await f.follower.follow(100, () => 0);
  assertEquals(f.batches, [2, 2]);
  assertEquals(f.asked, []);
});

Deno.test("ServeCompactionFollower.follow: at a far member's costs, every command makes progress on hot partitions whose differences are too large or fit only a whole budget (swamp-club#5451)", async () => {
  const hot = ["hot-a", "hot-b", "hot-c", "hot-d", "hot-e"];
  const difference = (n: number): ServePartitionBase => ({
    seq: 10,
    horizon: 0,
    entries: Array.from({ length: n }, () => ({}) as never),
    removed: [],
  });
  const fixture = follower({
    partitions: hot.map((partition, i) => entry(partition, 5_000 + i)),
    positions: new Map(hot.map((p) => [p, { compacted: 7, source: 7 }])),
    // fits one budget, never what is left after its own read
    reads: new Map([["hot-a", difference(12_000)], [
      "hot-b",
      difference(12_000),
    ]]),
    differenceTooLarge: (partition) => !["hot-a", "hot-b"].includes(partition),
    fetchMs: 430,
    pageMs: 430,
    pages: 2,
  });
  const done = new Set<string>();
  for (let command = 1; done.size < hot.length; command++) {
    assert(command <= 20, `${[...done]} after 20 commands`);
    const before = fixture.installs.length + fixture.swapped.length;
    const report = await fixture.follower.follow(1_000, () => 10);
    const progress = report.installed + report.staged + report.bootstrapped +
      report.refused;
    assert(progress > 0, `command ${command} made no progress`);
    for (const install of fixture.installs) done.add(install.partition);
    for (const partition of fixture.swapped) done.add(partition);
    fixture.seeInstalled([...done]);
    fixture.advanceWall(IDLE_RECHECK_MS);
    assert(fixture.installs.length + fixture.swapped.length >= before);
  }
});

Deno.test("ServeCompactionFollower.follow: a staging under way goes before the reads, so whole partitions cannot spend the budget it needs (swamp-club#5451)", async () => {
  const run = follower({
    partitions: [
      entry("hot", WHOLE_INSTALL_MAX_ROWS + 1),
      entry("w1", 1),
      entry("w2", 1),
      entry("w3", 1),
    ],
    // one read leaves less than a page
    fetchMs: 900,
    pageMs: 100,
    pages: 3,
  });
  run.seeStaging({
    partition: "hot",
    seq: 10,
    next: "2",
    complete: false,
    rows: 1,
  });
  const report = await run.follower.follow(1_000, () => 10);
  assert(report.staged > 0, JSON.stringify(report));
});

Deno.test("ServeCompactionFollower.follow: a staging whose partition serve folded again restarts from serve's new base, never installing the old one (swamp-club#5451)", async () => {
  const run = follower({
    partitions: [entry("hot", WHOLE_INSTALL_MAX_ROWS + 1)],
    pages: 2,
  });
  run.seeStaging({
    partition: "hot",
    seq: 9,
    next: "2",
    complete: false,
    rows: 1,
  });
  await run.follower.follow(1_000, () => 10);
  assertEquals(run.swapped, ["hot"]);
  assertEquals(run.pagesAsked.length, 3);
});

Deno.test("ServeCompactionFollower.follow: a read that comes back too large teaches the command its cost, so no read starts that the budget left cannot pay (swamp-club#5451)", async () => {
  const run = follower({
    partitions: [
      entry("hot", WHOLE_INSTALL_MAX_ROWS + 1),
      entry("d1", WHOLE_INSTALL_MAX_ROWS + 2),
      entry("d2", WHOLE_INSTALL_MAX_ROWS + 3),
    ],
    positions: new Map([
      ["d1", { compacted: 7, source: 7 }],
      ["d2", { compacted: 7, source: 7 }],
    ]),
    differenceTooLarge: () => true,
    fetchMs: 600,
  });
  // a complete staging swaps first, so the 413 after it waits for the next command
  run.seeStaging({ partition: "hot", seq: 10, complete: true, rows: 1 });
  const report = await run.follower.follow(1_000, () => 10);
  assertEquals(run.swapped, ["hot"]);
  assertEquals(run.asked.map((one) => one.partition), ["d1"]);
  assertEquals(report.deferred, 2);
});

Deno.test("ServeCompactionFollower.follow: a staging that serve's folds restart every command leaves half the budget, so the partitions behind it still install (swamp-club#5451)", async () => {
  let seq = 10;
  const run = follower({
    partitions: [
      entry("hot", WHOLE_INSTALL_MAX_ROWS + 1),
      entry("w1", 1),
      entry("w2", 1),
    ],
    pageMs: 250,
    pages: 10,
    pageSeq: () => seq,
    fetchMs: 100,
  });
  run.seeStaging({
    partition: "hot",
    seq: 9,
    next: "2",
    complete: false,
    rows: 1,
  });
  for (let command = 0; command < 2; command++) {
    seq++;
    await run.follower.follow(1_000, () => 10);
    run.seeInstalled(run.installs.map((install) => install.partition));
    run.advanceWall(IDLE_RECHECK_MS);
  }
  assertEquals(
    run.installs.map((install) => install.partition).sort(),
    ["w1", "w2"],
  );
});

Deno.test("ServeCompactionFollower.follow: a staging page cut short on a small leftover budget keeps its page size (swamp-club#5451)", async () => {
  const run = follower({
    partitions: [entry("d", WHOLE_INSTALL_MAX_ROWS + 1)],
    positions: new Map([["d", { compacted: 7, source: 7 }]]),
    differenceTooLarge: () => true,
    pageAborts: () => true,
    fetchMs: 50,
  });
  await run.follower.follow(100, () => 10);
  assertEquals(run.pagesAsked.length, 1);
  assertEquals(run.pageLimits.get("d"), undefined);
});

Deno.test("ServeCompactionFollower.follow: the copy's owner index is built only by a command with partitions to install, which leaves them for the next (swamp-club#5460)", async () => {
  let ensured = 0;
  let missing = true;
  const run = follower({
    partitions: [entry("a", 1), entry("b", 1)],
    ensureOwnerIndex: () => {
      ensured++;
      const built = missing;
      missing = false;
      return Promise.resolve(built);
    },
  });
  const building = await run.follower.follow(1_000, () => 10);
  assertEquals(building.outcome, "indexing");
  assertEquals(building.deferred, 2);
  assertEquals(run.installs, []);
  assertEquals(run.asked, []);
  run.advanceWall(IDLE_RECHECK_MS);
  const next = await run.follower.follow(1_000, () => 10);
  assertEquals(next.outcome, "followed");
  assertEquals(next.installed, 2);
  assertEquals(ensured, 2);
});

Deno.test("ServeCompactionFollower.follow: a command with nothing to install never builds the owner index (swamp-club#5460)", async () => {
  let ensured = 0;
  const run = follower({
    partitions: [entry("a", 1, { seq: 7 })],
    positions: new Map([["a", { compacted: 7 }]]),
    ensureOwnerIndex: () => {
      ensured++;
      return Promise.resolve(true);
    },
  });
  const report = await run.follower.follow(1_000, () => 10);
  assertEquals(report.outcome, "followed");
  assertEquals(report.installed, 0);
  assertEquals(ensured, 0);
});

Deno.test("ServeCompactionFollower.follow: a complete staging whose swap no budget fits, under the row cap, swaps as the first work of a command given a whole budget (swamp-club#5460)", async () => {
  const hot = WHOLE_INSTALL_MAX_ROWS + 1;
  const run = follower({ partitions: [entry("hot", hot)] });
  run.seeStaging({ partition: "hot", seq: 10, complete: true, rows: 40_000 });
  const report = await run.follower.follow(1_000, () => 0);
  assertEquals(run.swapped, ["hot"]);
  assertEquals(report.bootstrapped, 1);
  assertEquals(run.pageLimits.has("hot"), false);
});

Deno.test("followEachWithin: the first copy followed, past any skipped, gets the whole budget, so a swap no budget fits still runs at a command's end (swamp-club#5460)", async () => {
  const hot = WHOLE_INSTALL_MAX_ROWS + 1;
  const run = follower({ partitions: [entry("hot", hot)] });
  run.seeStaging({ partition: "hot", seq: 10, complete: true, rows: 40_000 });
  const budgets: number[] = [];
  await followEachWithin(
    [
      {
        datastorePath: "offline-copy",
        followServeCompaction: () => Promise.resolve(),
      },
      {
        datastorePath: "copy",
        followServeCompaction: (budgetMs) => {
          budgets.push(budgetMs);
          return run.follower.follow(budgetMs, () => 0);
        },
      },
    ],
    1_000,
    {
      followsServe: () => true,
      offline: (path) => path === "offline-copy",
    },
  );
  assertEquals(budgets, [1_000]);
  assertEquals(run.swapped, ["hot"]);
});
