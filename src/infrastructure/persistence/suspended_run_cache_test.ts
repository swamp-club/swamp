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

import { assertEquals, assertRejects } from "@std/assert";
import type { RunIndexStamp } from "./run_index_cache.ts";
import {
  type LineCorrection,
  type LoadedSuspendedRuns,
  MAX_RECORD_CHECKS,
  MAX_REMOVED_RUN_CHECKS,
  SUSPENDED_RUNS_REVALIDATE_MS,
  SuspendedRunCache,
} from "./suspended_run_cache.ts";
import type {
  RecordFingerprint,
  RunIndexLine,
  RunIndexPosition,
  WorkflowRunIndexEntry,
} from "./workflow_run_index.ts";

const NOW = Date.UTC(2026, 5, 1);
const OLD = NOW - 60_000;
const WF = "wf";
const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const C = "00000000-0000-4000-8000-00000000000c";

function entryOf(
  status: string,
  record?: RecordFingerprint,
): WorkflowRunIndexEntry {
  return {
    status,
    workflowId: WF,
    workflowName: WF,
    tags: {},
    inputs: {},
    ...(record ? { record } : {}),
  };
}

function put(id: string, status: string): RunIndexLine {
  return { id, entry: entryOf(status) };
}

function positionAt(offset: number): RunIndexPosition {
  return {
    file: { mtimeMs: OLD, size: offset },
    offset,
    header: new Uint8Array(),
    anchor: new Uint8Array(),
  };
}

function harness(
  options: { recordsBesideIndex?: boolean; maxRuns?: number } = {},
) {
  const index = new Map<string, WorkflowRunIndexEntry>();
  const records = new Map<string, RecordFingerprint>();
  const world = {
    now: NOW,
    stamp: {
      index: { mtimeMs: OLD, size: 1 },
      dirMtimeMs: OLD,
    } as RunIndexStamp | undefined,
    loads: 0,
    tails: 0,
    counts: 0,
    stats: [] as string[],
    checks: [] as string[],
    batches: 0,
    correction: "agrees" as LineCorrection,
    noPosition: false,
    noIndex: false,
    tailLost: false,
    countOf: undefined as number | undefined,
    lines: [] as RunIndexLine[],
    duringTail: undefined as (() => Promise<void>) | undefined,
    loadError: undefined as Error | undefined,
    duringLoad: undefined as (() => void) | undefined,
    statError: undefined as Error | undefined,
    duringStat: undefined as (() => void) | undefined,
  };
  let version = 1;
  const cache = new SuspendedRunCache({
    stamp: () => Promise.resolve(world.stamp),
    load: () => {
      world.loads++;
      world.duringLoad?.();
      if (world.loadError) return Promise.reject(world.loadError);
      if (world.noIndex) return Promise.resolve(null);
      const loaded: LoadedSuspendedRuns = {
        entries: Object.fromEntries(index),
        ...(world.noPosition
          ? {}
          : { position: positionAt(world.lines.length) }),
      };
      return Promise.resolve(loaded);
    },
    tail: async (_workflowId, position) => {
      world.tails++;
      await world.duringTail?.();
      if (world.tailLost) return null;
      return {
        lines: world.lines.slice(position.offset),
        position: positionAt(world.lines.length),
      };
    },
    recordsBesideIndex: options.recordsBesideIndex ?? true,
    countRecords: () => {
      world.counts++;
      return Promise.resolve(world.countOf ?? index.size);
    },
    statRecord: (_workflowId, runId) => {
      world.stats.push(runId);
      world.duringStat?.();
      if (world.statError) return Promise.reject(world.statError);
      return Promise.resolve(records.get(runId) ?? null);
    },
    correctLines: (_workflowId, lineStatuses) => {
      world.batches++;
      world.checks.push(...lineStatuses.keys());
      return Promise.resolve(
        new Map(
          [...lineStatuses.keys()].map((id) => [id, world.correction]),
        ),
      );
    },
  }, { now: () => world.now, maxRuns: options.maxRuns });

  const move = () => {
    version++;
    world.stamp = {
      index: { mtimeMs: OLD + version, size: version },
      dirMtimeMs: OLD + version,
    };
  };
  return {
    cache,
    world,
    records,
    move,
    seed(...lines: RunIndexLine[]) {
      for (const line of lines) {
        if ("removed" in line) index.delete(line.id);
        else index.set(line.id, line.entry);
      }
    },
    append(...lines: RunIndexLine[]) {
      for (const line of lines) {
        if ("removed" in line) index.delete(line.id);
        else index.set(line.id, line.entry);
      }
      world.lines.push(...lines);
      move();
    },
    async ids(workflowId = WF) {
      const got = await cache.get(workflowId);
      return got === null ? null : Object.keys(got).sort();
    },
  };
}

Deno.test("SuspendedRunCache: an unchanged stamp answers with no read of the index", async () => {
  const h = harness();
  h.seed(put(A, "suspended"), put(B, "succeeded"));
  assertEquals(await h.ids(), [A]);
  assertEquals(await h.ids(), [A]);
  assertEquals([h.world.loads, h.world.tails], [1, 0]);
});

Deno.test("SuspendedRunCache: follows appended lines with no listing and no whole read", async () => {
  const h = harness();
  h.seed(put(A, "suspended"), put(B, "succeeded"));
  await h.ids();
  h.append(put(C, "suspended"));
  assertEquals(await h.ids(), [A, C]);
  h.append(put(A, "succeeded"), put(C, "succeeded"), put(C, "suspended"));
  assertEquals(await h.ids(), [C]);
  assertEquals(
    [h.world.loads, h.world.tails, h.world.counts],
    [1, 2, 0],
  );
});

Deno.test("SuspendedRunCache: a racy stamp is followed again though it does not move", async () => {
  const h = harness();
  h.seed(put(A, "suspended"));
  h.world.stamp = {
    index: { mtimeMs: NOW - 1, size: 1 },
    dirMtimeMs: NOW - 1,
  };
  await h.ids();
  await h.ids();
  assertEquals([h.world.loads, h.world.tails], [1, 1]);
  h.world.now += 5_000;
  await h.ids();
  await h.ids();
  assertEquals([h.world.loads, h.world.tails], [1, 2]);
});

Deno.test("SuspendedRunCache: a tail that cannot be followed reads the index whole", async () => {
  const h = harness();
  h.seed(put(A, "suspended"));
  await h.ids();
  h.append(put(B, "suspended"));
  h.world.tailLost = true;
  assertEquals(await h.ids(), [A, B]);
  assertEquals(h.world.loads, 2);
});

Deno.test("SuspendedRunCache: a removed index is loaded, and no index is null and kept nowhere", async () => {
  const h = harness();
  h.seed(put(A, "suspended"));
  await h.ids();
  h.world.stamp = { index: null, dirMtimeMs: OLD };
  h.world.noIndex = true;
  assertEquals(await h.ids(), null);
  assertEquals(h.cache.runs, 0);
  assertEquals(await h.ids(), null);
  assertEquals(h.world.loads, 3);
});

Deno.test("SuspendedRunCache: keeps nothing without a stamp or a position", async () => {
  const h = harness();
  h.seed(put(A, "suspended"));
  h.world.noPosition = true;
  assertEquals(await h.ids(), [A]);
  assertEquals(h.cache.runs, 0);
  h.world.noPosition = false;
  h.world.stamp = undefined;
  assertEquals(await h.ids(), [A]);
  assertEquals(h.cache.runs, 0);
});

Deno.test("SuspendedRunCache: a changing index is checked whole once the interval has passed, an idle one is not", async () => {
  const h = harness();
  h.seed(put(A, "suspended"));
  await h.ids();
  h.world.now += SUSPENDED_RUNS_REVALIDATE_MS;
  await h.ids();
  assertEquals(h.world.loads, 1);
  h.append(put(B, "succeeded"));
  await h.ids();
  assertEquals(h.world.loads, 2);

  h.append(put(C, "succeeded"));
  h.world.now -= 1;
  await h.ids();
  assertEquals(h.world.loads, 3);
});

Deno.test("SuspendedRunCache: a change followed and then idle is still checked whole once the interval has passed, and only once", async () => {
  const h = harness();
  h.seed(put(A, "suspended"));
  await h.ids();
  h.move();
  await h.ids();
  await h.ids();
  assertEquals(h.world.loads, 1);
  h.world.now += SUSPENDED_RUNS_REVALIDATE_MS;
  await h.ids();
  assertEquals(h.world.loads, 2);
  h.world.now += SUSPENDED_RUNS_REVALIDATE_MS;
  await h.ids();
  assertEquals(h.world.loads, 2);
});

Deno.test("SuspendedRunCache: a removed run whose record is gone is followed, one whose record is there reads the index whole", async () => {
  const h = harness();
  h.seed(put(A, "suspended"), put(B, "succeeded"));
  await h.ids();
  h.append({ id: A, removed: true });
  assertEquals(await h.ids(), []);
  assertEquals(h.world.loads, 1);

  h.append({ id: B, removed: true });
  h.records.set(B, { mtimeMs: OLD, size: 1 });
  await h.ids();
  assertEquals(h.world.loads, 2);

  h.append({ id: C, removed: true }, put(C, "suspended"));
  h.records.set(C, { mtimeMs: OLD, size: 1 });
  assertEquals(await h.ids(), [C]);
  assertEquals(h.world.loads, 2);
});

Deno.test("SuspendedRunCache: no path is built from an id that is not a run id", async () => {
  const h = harness();
  h.seed(put(A, "suspended"));
  await h.ids();
  h.append({ id: "../../etc/passwd", removed: true });
  await h.ids();
  assertEquals(h.world.loads, 2);
  h.append(put("../x", "running"));
  await h.ids();
  assertEquals(h.world.stats, []);
});

Deno.test("SuspendedRunCache: too many removals read the index whole with no stat of each", async () => {
  const h = harness();
  h.seed(put(A, "suspended"));
  await h.ids();
  h.append(
    ...Array.from(
      { length: MAX_REMOVED_RUN_CHECKS + 1 },
      (): RunIndexLine => ({ id: crypto.randomUUID(), removed: true }),
    ),
  );
  assertEquals(await h.ids(), [A]);
  assertEquals([h.world.loads, h.world.stats.length], [2, 0]);
});

Deno.test("SuspendedRunCache: records kept elsewhere are counted when their directory moved, and a difference reads the index whole", async () => {
  const h = harness({ recordsBesideIndex: false });
  h.seed(put(A, "suspended"));
  await h.ids();
  h.append(put(B, "succeeded"));
  await h.ids();
  assertEquals([h.world.counts, h.world.loads], [1, 1]);

  h.world.stamp = {
    ...h.world.stamp!,
    index: { mtimeMs: OLD + 500, size: 500 },
  };
  await h.ids();
  assertEquals([h.world.counts, h.world.loads], [1, 1]);

  h.move();
  h.world.countOf = 7;
  assertEquals(await h.ids(), [A]);
  assertEquals([h.world.counts, h.world.loads], [2, 2]);
  assertEquals(h.cache.runs, 2);
});

Deno.test("SuspendedRunCache: an unfinished run's record is read once it has held still, and once per change", async () => {
  const h = harness();
  h.seed(put(A, "running"), put(B, "succeeded"));
  h.records.set(A, { mtimeMs: OLD, size: 1 });
  h.records.set(B, { mtimeMs: OLD, size: 1 });
  await h.ids();
  await h.ids();
  assertEquals(h.world.checks, []);
  await h.ids();
  assertEquals(h.world.checks, [A]);
  const tails = h.world.tails;
  await h.ids();
  assertEquals(h.world.tails, tails);

  h.records.set(A, { mtimeMs: OLD + 1, size: 2 });
  h.move();
  await h.ids();
  h.records.set(A, { mtimeMs: OLD + 2, size: 3 });
  h.move();
  await h.ids();
  assertEquals(h.world.checks, [A]);
  await h.ids();
  assertEquals(h.world.checks, [A, A]);
  assertEquals(h.world.stats.includes(B), false);
});

Deno.test("SuspendedRunCache: a record whose stat is racy is not read yet", async () => {
  const h = harness();
  h.seed(put(A, "running"));
  h.records.set(A, { mtimeMs: NOW - 1, size: 1 });
  await h.ids();
  await h.ids();
  await h.ids();
  assertEquals(h.world.checks, []);
  h.world.now += 5_000;
  await h.ids();
  assertEquals(h.world.checks, [A]);
});

Deno.test("SuspendedRunCache: a line built from the record as it stands needs no read", async () => {
  const h = harness();
  const record = { mtimeMs: OLD, size: 1 };
  h.seed({ id: A, entry: entryOf("interrupted", record) });
  h.records.set(A, record);
  for (let i = 0; i < 3; i++) await h.ids();
  assertEquals(h.world.checks, []);
  assertEquals(h.world.tails, 1);
});

Deno.test("SuspendedRunCache: a line found older than its record is corrected and the index read whole", async () => {
  const h = harness();
  h.seed(put(A, "running"));
  h.records.set(A, { mtimeMs: OLD, size: 1 });
  await h.ids();
  await h.ids();
  h.world.correction = "corrected";
  h.seed(put(A, "suspended"));
  assertEquals(await h.ids(), [A]);
  assertEquals([h.world.checks, h.world.loads], [[A], 2]);
});

Deno.test("SuspendedRunCache: every stale line is corrected in one pass, and one that cannot be is tried again only after a whole read", async () => {
  const h = harness();
  h.seed(put(A, "running"), put(B, "interrupted"), put(C, "pending"));
  for (const id of [A, B, C]) h.records.set(id, { mtimeMs: OLD, size: 1 });
  await h.ids();
  await h.ids();
  h.world.correction = "corrected";
  h.seed(put(A, "suspended"), put(B, "suspended"), put(C, "suspended"));
  assertEquals(await h.ids(), [A, B, C]);
  assertEquals([h.world.checks, h.world.loads], [[A, C, B], 2]);
  assertEquals(h.world.batches, 1);

  const failing = harness();
  failing.seed(put(A, "running"));
  failing.records.set(A, { mtimeMs: OLD, size: 1 });
  failing.world.correction = "failed";
  for (let i = 0; i < 6; i++) await failing.ids();
  assertEquals([failing.world.checks, failing.world.loads], [[A], 1]);

  failing.world.now += SUSPENDED_RUNS_REVALIDATE_MS;
  failing.world.correction = "corrected";
  await failing.ids();
  assertEquals([failing.world.checks, failing.world.loads], [[A], 2]);
  failing.seed(put(A, "suspended"));
  assertEquals(await failing.ids(), [A]);
  assertEquals([failing.world.checks, failing.world.loads], [[A, A], 3]);
});

Deno.test("SuspendedRunCache: a pass reads a bounded number of records, and the rest on the passes after", async () => {
  const h = harness();
  const ids = Array.from(
    { length: MAX_RECORD_CHECKS + 5 },
    () => crypto.randomUUID() as string,
  );
  for (const id of ids) {
    h.seed(put(id, "interrupted"));
    h.records.set(id, { mtimeMs: OLD, size: 1 });
  }
  await h.ids();
  await h.ids();
  await h.ids();
  assertEquals(h.world.checks.length, MAX_RECORD_CHECKS);
  await h.ids();
  assertEquals([...h.world.checks].sort(), [...ids].sort());
  const tails = h.world.tails;
  await h.ids();
  assertEquals(h.world.tails, tails);
});

Deno.test("SuspendedRunCache: the record reads of a pass go to pending and running runs first, then to the newest records", async () => {
  const h = harness();
  const backlog = Array.from(
    { length: MAX_RECORD_CHECKS + 5 },
    () => crypto.randomUUID() as string,
  );
  backlog.forEach((id, i) => {
    h.seed(put(id, "interrupted"));
    h.records.set(id, { mtimeMs: OLD + i, size: 1 });
  });
  h.seed(put(A, "running"), put(B, "pending"), put(C, "interrupted"));
  h.records.set(A, { mtimeMs: OLD - 2, size: 1 });
  h.records.set(B, { mtimeMs: OLD - 1, size: 1 });
  h.records.set(C, { mtimeMs: OLD + 1_000, size: 1 });
  for (let i = 0; i < 3; i++) await h.ids();
  const newestFirst = [B, A, C, ...backlog.toReversed()];
  assertEquals(h.world.checks, newestFirst.slice(0, MAX_RECORD_CHECKS));
  await h.ids();
  assertEquals(h.world.checks, newestFirst);
});

Deno.test("SuspendedRunCache: a whole read keeps what was checked, unless the run's line changed status", async () => {
  const h = harness();
  h.seed(put(A, "running"), put(B, "running"));
  h.records.set(A, { mtimeMs: OLD, size: 1 });
  h.records.set(B, { mtimeMs: OLD, size: 1 });
  for (let i = 0; i < 3; i++) await h.ids();
  assertEquals(h.world.checks, [A, B]);

  h.seed(put(B, "interrupted"));
  h.move();
  h.world.tailLost = true;
  await h.ids();
  h.world.tailLost = false;
  for (let i = 0; i < 3; i++) await h.ids();
  assertEquals([h.world.checks, h.world.loads], [[A, B, B], 2]);
});

Deno.test("SuspendedRunCache: a stamp racy when taken is not settled by a slow whole read", async () => {
  const h = harness();
  h.seed(put(A, "suspended"));
  h.world.stamp = {
    index: { mtimeMs: OLD, size: 1 },
    dirMtimeMs: NOW - 1,
  };
  h.world.duringLoad = () => h.world.now += 5_000;
  await h.ids();
  await h.ids();
  assertEquals([h.world.loads, h.world.tails], [1, 1]);
});

Deno.test("SuspendedRunCache: a stat that fails does not fail the listing, and a removed run it is of reads the index whole", async () => {
  const h = harness();
  h.seed(put(A, "suspended"), put(B, "running"));
  await h.ids();
  h.world.statError = new Error("stale handle");
  h.append(put(C, "suspended"));
  assertEquals(await h.ids(), [A, C]);
  assertEquals(h.world.loads, 1);
  h.append({ id: C, removed: true });
  assertEquals(await h.ids(), [A]);
  assertEquals(h.world.loads, 2);

  h.world.statError = undefined;
  h.records.set(B, { mtimeMs: OLD, size: 1 });
  await h.ids();
  await h.ids();
  assertEquals(h.world.checks, [B]);
});

Deno.test("SuspendedRunCache: a stat that fails once the read is aborted rejects with the reason", async () => {
  for (const line of [put(B, "running"), { id: B, removed: true as const }]) {
    const h = harness();
    h.seed(put(A, "suspended"));
    await h.ids();
    h.append(line);
    const abort = new AbortController();
    h.world.statError = new Error("stale handle");
    h.world.duringStat = () =>
      abort.abort(new DOMException("stopping", "AbortError"));
    await assertRejects(
      () => h.cache.get(WF, abort.signal),
      DOMException,
      "stopping",
    );
    assertEquals(h.world.loads, 1);
  }
});

Deno.test("SuspendedRunCache: a read overtaken by another reads the index whole", async () => {
  const h = harness();
  h.seed(put(A, "suspended"));
  await h.ids();
  h.append(put(B, "suspended"));
  h.world.duringTail = async () => {
    h.world.duringTail = undefined;
    assertEquals(await h.ids(), [A, B]);
  };
  assertEquals(await h.ids(), [A, B]);
  assertEquals(h.world.loads, 2);
  h.append(put(A, "succeeded"));
  assertEquals(await h.ids(), [B]);
  assertEquals(h.cache.runs, 2);
});

Deno.test("SuspendedRunCache: a failed or aborted read keeps no part of a state", async () => {
  const h = harness();
  h.seed(put(A, "suspended"));
  await h.ids();
  const abort = new AbortController();
  h.append(put(B, "suspended"));
  h.world.duringTail = () => {
    abort.abort(new DOMException("stopping", "AbortError"));
    return Promise.resolve();
  };
  await assertRejects(
    () => h.cache.get(WF, abort.signal),
    DOMException,
    "stopping",
  );
  h.world.duringTail = undefined;
  assertEquals(await h.ids(), [A, B]);
  assertEquals(h.world.loads, 1);

  h.append(put(C, "suspended"));
  h.world.tailLost = true;
  h.world.loadError = new Error("unreadable");
  await assertRejects(() => h.cache.get(WF), Error, "unreadable");
  assertEquals(h.cache.runs, 0);
  h.world.loadError = undefined;
  assertEquals(await h.ids(), [A, B, C]);
});

Deno.test("SuspendedRunCache: evicts the least recently used workflow, and keeps none over the cap", async () => {
  const h = harness({ maxRuns: 3 });
  h.seed(put(A, "suspended"), put(B, "succeeded"));
  await h.ids("one");
  await h.ids("two");
  assertEquals(h.cache.runs, 2);
  await h.ids("two");
  assertEquals(h.world.loads, 2);
  await h.ids("one");
  assertEquals(h.world.loads, 3);

  h.seed(
    put(C, "suspended"),
    put(crypto.randomUUID(), "succeeded"),
  );
  h.cache.delete("one");
  assertEquals(await h.ids("one"), [A, C]);
  assertEquals(h.cache.runs, 0);
});
