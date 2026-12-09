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

import { assertEquals, assertRejects, assertStrictEquals } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import { RunIndexSnapshot } from "../../domain/workflows/run_index_snapshot.ts";
import type { WorkflowRunSummary } from "../../domain/workflows/workflow_run_summary.ts";
import {
  type FollowedRunIndex,
  type LoadedRunIndex,
  RUN_INDEX_REVALIDATE_MS,
  RunIndexCache,
  type RunIndexStamp,
} from "./run_index_cache.ts";
import type { RunIndexPosition } from "./workflow_run_index.ts";
import { withCapturedSpans } from "../tracing/span_test_helpers.ts";

const NOW = Date.UTC(2026, 5, 1);
const OLD = NOW - 60_000;

function snapshotOf(count: number): RunIndexSnapshot {
  return RunIndexSnapshot.of(
    Array.from({ length: count }, (_, i): WorkflowRunSummary => ({
      id: `run-${i}`,
      workflowId: "wf",
      workflowName: "wf",
      status: "succeeded",
      startedAt: new Date(OLD + i),
      tags: {},
      inputs: {},
    })),
  );
}

function stampAt(
  indexMtime: number,
  dirMtime: number,
  size = 10,
): RunIndexStamp {
  return {
    index: { mtimeMs: indexMtime, size, ctimeMs: indexMtime, ino: 1 },
    dirMtimeMs: dirMtime,
  };
}

function harness(
  options: { maxRuns?: number; now?: number } = {},
) {
  const stamps = new Map<string, RunIndexStamp | undefined>();
  let loads = 0;
  const cache = new RunIndexCache({
    stamp: (id) => Promise.resolve(stamps.get(id)),
    maxRuns: options.maxRuns,
    now: () => options.now ?? NOW,
  });
  const load = (
    snapshot: RunIndexSnapshot,
    fromIndex = true,
  ) =>
  (): Promise<LoadedRunIndex> => {
    loads++;
    return Promise.resolve({ snapshot, fromIndex });
  };
  return {
    cache,
    stamps,
    load,
    get loads() {
      return loads;
    },
  };
}

Deno.test("RunIndexCache: reuses a snapshot while its stamp is unchanged", async () => {
  const h = harness();
  h.stamps.set("wf", stampAt(OLD, OLD));
  const snapshot = snapshotOf(3);
  const first = await h.cache.get("wf", h.load(snapshot));
  const second = await h.cache.get("wf", h.load(snapshotOf(1)));
  assertStrictEquals(first, snapshot);
  assertStrictEquals(second, snapshot);
  assertEquals(h.loads, 1);
  assertEquals(h.cache.runs, 3);
});

Deno.test("RunIndexCache: a changed index file or records directory reloads", async () => {
  const h = harness();
  h.stamps.set("wf", stampAt(OLD, OLD));
  await h.cache.get("wf", h.load(snapshotOf(1)));

  h.stamps.set("wf", stampAt(OLD, OLD, 11));
  await h.cache.get("wf", h.load(snapshotOf(2)));
  assertEquals(h.loads, 2);

  h.stamps.set("wf", stampAt(OLD, OLD + 1, 11));
  const fresh = snapshotOf(3);
  assertStrictEquals(await h.cache.get("wf", h.load(fresh)), fresh);
  assertEquals(h.loads, 3);
  assertEquals(h.cache.runs, 3);
});

Deno.test("RunIndexCache: does not keep a snapshot whose stat is too recent or in the future", async () => {
  for (const mtime of [NOW - 500, NOW + 60_000]) {
    const indexRacy = harness();
    indexRacy.stamps.set("wf", stampAt(mtime, OLD));
    await indexRacy.cache.get("wf", indexRacy.load(snapshotOf(1)));
    await indexRacy.cache.get("wf", indexRacy.load(snapshotOf(1)));
    assertEquals(indexRacy.loads, 2);

    const dirRacy = harness();
    dirRacy.stamps.set("wf", stampAt(OLD, mtime));
    await dirRacy.cache.get("wf", dirRacy.load(snapshotOf(1)));
    await dirRacy.cache.get("wf", dirRacy.load(snapshotOf(1)));
    assertEquals(dirRacy.loads, 2);
  }
});

Deno.test("RunIndexCache: does not keep a snapshot whose index ctime is too recent, though its mtime is old", async () => {
  // an in-place rewrite that sets the mtime back moves only the ctime, which
  // Deno reports in whole seconds
  const stamp: RunIndexStamp = {
    index: { mtimeMs: OLD, size: 10, ctimeMs: NOW - 500, ino: 1 },
    dirMtimeMs: OLD,
  };
  const racy = harness();
  racy.stamps.set("wf", stamp);
  await racy.cache.get("wf", racy.load(snapshotOf(1)));
  await racy.cache.get("wf", racy.load(snapshotOf(1)));
  assertEquals(racy.loads, 2);

  const settled = harness({ now: NOW + 2_000 });
  settled.stamps.set("wf", stamp);
  await settled.cache.get("wf", settled.load(snapshotOf(1)));
  await settled.cache.get("wf", settled.load(snapshotOf(1)));
  assertEquals(settled.loads, 1);
});

Deno.test("RunIndexCache: keeps nothing without an mtime, or for a snapshot not built from the index", async () => {
  const noMtime = harness();
  noMtime.stamps.set("wf", undefined);
  await noMtime.cache.get("wf", noMtime.load(snapshotOf(1)));
  await noMtime.cache.get("wf", noMtime.load(snapshotOf(1)));
  assertEquals(noMtime.loads, 2);

  const fallback = harness();
  fallback.stamps.set("wf", stampAt(OLD, OLD));
  await fallback.cache.get("wf", fallback.load(snapshotOf(1), false));
  await fallback.cache.get("wf", fallback.load(snapshotOf(1), false));
  assertEquals(fallback.loads, 2);
  assertEquals(fallback.cache.runs, 0);
});

Deno.test("RunIndexCache: does not keep a snapshot when the stamp moved during the load", async () => {
  const h = harness();
  h.stamps.set("wf", stampAt(OLD, OLD));
  await h.cache.get("wf", () => {
    h.stamps.set("wf", stampAt(OLD + 1, OLD + 1));
    return Promise.resolve({ snapshot: snapshotOf(1), fromIndex: true });
  });
  await h.cache.get("wf", h.load(snapshotOf(1)));
  await h.cache.get("wf", h.load(snapshotOf(1)));
  assertEquals(h.loads, 1);
});

Deno.test("RunIndexCache: evicts the least recently used workflows past the cap, and never keeps one over it", async () => {
  const h = harness({ maxRuns: 5 });
  for (const id of ["a", "b", "c"]) h.stamps.set(id, stampAt(OLD, OLD));
  await h.cache.get("a", h.load(snapshotOf(2)));
  await h.cache.get("b", h.load(snapshotOf(2)));
  await h.cache.get("a", h.load(snapshotOf(2)));
  await h.cache.get("c", h.load(snapshotOf(2)));
  assertEquals(h.cache.runs, 4);
  assertEquals(h.loads, 3);

  await h.cache.get("a", h.load(snapshotOf(2)));
  await h.cache.get("b", h.load(snapshotOf(2)));
  assertEquals(h.loads, 4);

  h.stamps.set("big", stampAt(OLD, OLD));
  await h.cache.get("big", h.load(snapshotOf(6)));
  await h.cache.get("big", h.load(snapshotOf(6)));
  assertEquals(h.loads, 6);
  assertEquals(h.cache.runs <= 5, true);
});

Deno.test("RunIndexCache: a failed load leaves no entry behind", async () => {
  const h = harness();
  h.stamps.set("wf", stampAt(OLD, OLD));
  await h.cache.get("wf", h.load(snapshotOf(2)));
  h.stamps.set("wf", stampAt(OLD + 1, OLD));
  await assertRejects(() =>
    h.cache.get("wf", () => Promise.reject(new Error("boom")))
  );
  assertEquals(h.cache.runs, 0);
  h.stamps.set("wf", stampAt(OLD, OLD));
  await h.cache.get("wf", h.load(snapshotOf(1)));
  assertEquals(h.loads, 2);
});

Deno.test("RunIndexCache.delete: drops a workflow's snapshot", async () => {
  const h = harness();
  h.stamps.set("wf", stampAt(OLD, OLD));
  await h.cache.get("wf", h.load(snapshotOf(2)));
  h.cache.delete("wf");
  assertEquals(h.cache.runs, 0);
  await h.cache.get("wf", h.load(snapshotOf(2)));
  assertEquals(h.loads, 2);
});

function deferredLoads() {
  const releases: Array<(result: LoadedRunIndex | Error) => void> = [];
  return {
    releases,
    load: (snapshot: RunIndexSnapshot) => () =>
      new Promise<LoadedRunIndex>((resolve, reject) =>
        releases.push((result) =>
          result instanceof Error
            ? reject(result)
            : resolve(result ?? { snapshot, fromIndex: true })
        )
      ),
  };
}

Deno.test("RunIndexCache: overlapping reads from the same stamp share one load and count its runs once", async () => {
  const h = harness();
  h.stamps.set("wf", stampAt(OLD, OLD));
  const d = deferredLoads();
  const snapshot = snapshotOf(3);
  const reads = Array.from(
    { length: 5 },
    () => h.cache.get("wf", d.load(snapshot)),
  );
  await waitFor(
    () => Promise.resolve(d.releases.length >= 1),
    "the first read to start loading",
  );
  // waitFor polls on a timer, so every read has reached the cache by now:
  // one load, shared.
  assertEquals(d.releases.length, 1);
  d.releases[0]({ snapshot, fromIndex: true });
  for (const read of await Promise.all(reads)) {
    assertStrictEquals(read, snapshot);
  }
  assertEquals(d.releases.length, 1);
  assertEquals(h.cache.runs, 3);
  assertStrictEquals(await h.cache.get("wf", h.load(snapshotOf(1))), snapshot);
  h.cache.delete("wf");
  assertEquals(h.cache.runs, 0);
});

Deno.test("RunIndexCache: a read after a write does not wait on a load from before it", async () => {
  const h = harness();
  h.stamps.set("wf", stampAt(OLD, OLD));
  const d = deferredLoads();
  const stale = snapshotOf(1);
  const fresh = snapshotOf(2);
  const first = h.cache.get("wf", d.load(stale));
  await waitFor(
    () => Promise.resolve(d.releases.length >= 1),
    "the first read to start loading",
  );
  h.stamps.set("wf", stampAt(OLD + 1, OLD + 1));
  const second = h.cache.get("wf", d.load(fresh));
  await waitFor(
    () => Promise.resolve(d.releases.length >= 2),
    "the second read to start its own load",
  );
  d.releases[1]({ snapshot: fresh, fromIndex: true });
  assertStrictEquals(await second, fresh);
  d.releases[0]({ snapshot: stale, fromIndex: true });
  assertStrictEquals(await first, stale);
  assertEquals(h.cache.runs, 2);
  assertStrictEquals(await h.cache.get("wf", h.load(snapshotOf(5))), fresh);
});

Deno.test("RunIndexCache: a shared load that fails fails every read waiting on it, and the next read loads again", async () => {
  const h = harness();
  h.stamps.set("wf", stampAt(OLD, OLD));
  const d = deferredLoads();
  const first = h.cache.get("wf", d.load(snapshotOf(1)));
  const second = h.cache.get("wf", d.load(snapshotOf(1)));
  await waitFor(
    () => Promise.resolve(d.releases.length >= 1),
    "the first read to start loading",
  );
  d.releases[0](new Error("boom"));
  await assertRejects(() => first, Error, "boom");
  await assertRejects(() => second, Error, "boom");
  assertEquals(h.cache.runs, 0);
  await h.cache.get("wf", h.load(snapshotOf(1)));
  assertEquals(h.loads, 1);
});

Deno.test("RunIndexCache: reads from a stamp too recent to trust do not share a load", async () => {
  const h = harness();
  h.stamps.set("wf", stampAt(NOW - 500, OLD));
  const d = deferredLoads();
  const first = h.cache.get("wf", d.load(snapshotOf(1)));
  const second = h.cache.get("wf", d.load(snapshotOf(1)));
  await waitFor(
    () => Promise.resolve(d.releases.length >= 2),
    "both reads to load for themselves",
  );
  d.releases[0]({ snapshot: snapshotOf(1), fromIndex: true });
  d.releases[1]({ snapshot: snapshotOf(1), fromIndex: true });
  await Promise.all([first, second]);
  assertEquals(d.releases.length, 2);
  assertEquals(h.cache.runs, 0);
});

Deno.test("RunIndexCache: cancelling the initiating reader keeps its shared load alive for a follower", async () => {
  const h = harness();
  h.stamps.set("wf", stampAt(OLD, OLD));
  const ready = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<LoadedRunIndex>();
  const abort = new AbortController();
  const first = h.cache.get("wf", (signal) => {
    ready.resolve(signal);
    return release.promise;
  }, abort.signal);
  const rejected = assertRejects(() => first, DOMException, "stopped");
  const waiting = h.cache.get("wf", h.load(snapshotOf(2)));
  const sharedSignal = await ready.promise;
  abort.abort(new DOMException("stopped", "AbortError"));
  await rejected;
  assertEquals(sharedSignal.aborted, false);
  const snapshot = snapshotOf(3);
  release.resolve({ snapshot, fromIndex: true });
  assertStrictEquals(await waiting, snapshot);
  assertEquals(h.loads, 0);
  assertEquals(h.cache.runs, 3);
});

Deno.test("RunIndexCache: cancelling every reader stops the loader and a later read retries", async () => {
  const h = harness();
  h.stamps.set("wf", stampAt(OLD, OLD));
  const ready = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<LoadedRunIndex>();
  const abort = new AbortController();
  const first = h.cache.get("wf", (signal) => {
    ready.resolve(signal);
    return release.promise;
  }, abort.signal);
  const rejected = assertRejects(() => first, DOMException, "stopped");
  const sharedSignal = await ready.promise;
  abort.abort(new DOMException("stopped", "AbortError"));
  await rejected;
  assertEquals(sharedSignal.aborted, true);
  const snapshot = snapshotOf(2);
  assertStrictEquals(await h.cache.get("wf", h.load(snapshot)), snapshot);
  // The old load finishes after its replacement. It must neither remove
  // the replacement nor cache a result that nobody is waiting for.
  release.resolve({ snapshot: snapshotOf(1), fromIndex: true });
  assertStrictEquals(await h.cache.get("wf", h.load(snapshotOf(9))), snapshot);
  assertEquals(h.cache.runs, 2);
});

const INDEX_LOAD_SPAN = "swamp.workflow_runs.index.load";

Deno.test("RunIndexCache.get: a miss opens an index.load span with the snapshot's runs, a hit opens none", async () => {
  await withCapturedSpans(async (spans) => {
    const h = harness();
    const workflowId = crypto.randomUUID();
    h.stamps.set(workflowId, stampAt(OLD, OLD));
    await h.cache.get(workflowId, h.load(snapshotOf(3)));
    const loads = spans.filter((s) => s.name === INDEX_LOAD_SPAN);
    assertEquals(loads.length, 1);
    assertEquals(loads[0].attributes["workflow.id"], workflowId);
    assertEquals(loads[0].attributes["workflow_runs.records"], 3);
    assertEquals(loads[0].attributes["run_index.joined_inflight"], false);

    await h.cache.get(workflowId, h.load(snapshotOf(1)));
    assertEquals(h.loads, 1);
    assertEquals(spans.filter((s) => s.name === INDEX_LOAD_SPAN).length, 1);
  });
});

Deno.test("RunIndexCache.get: a read that waits on another read's load records joined_inflight", async () => {
  await withCapturedSpans(async (spans) => {
    const h = harness();
    const workflowId = crypto.randomUUID();
    h.stamps.set(workflowId, stampAt(OLD, OLD));
    const d = deferredLoads();
    const snapshot = snapshotOf(2);
    const first = h.cache.get(workflowId, d.load(snapshot));
    const second = h.cache.get(workflowId, d.load(snapshot));
    await waitFor(
      () => Promise.resolve(d.releases.length >= 1),
      "the first read to start loading",
    );
    assertEquals(d.releases.length, 1);
    d.releases[0]({ snapshot, fromIndex: true });
    await Promise.all([first, second]);

    const loads = spans.filter((s) => s.name === INDEX_LOAD_SPAN);
    assertEquals(loads.length, 2);
    assertEquals(
      loads.map((s) => s.attributes["run_index.joined_inflight"]).sort(),
      [false, true],
    );
    for (const load of loads) {
      assertEquals(load.attributes["workflow_runs.records"], 2);
    }
  });
});

Deno.test("RunIndexCache.get: a follower records sharing even if the initiating reader cancels", async () => {
  await withCapturedSpans(async (spans) => {
    const h = harness();
    const workflowId = crypto.randomUUID();
    h.stamps.set(workflowId, stampAt(OLD, OLD));
    const d = deferredLoads();
    const abort = new AbortController();
    const first = h.cache.get(workflowId, d.load(snapshotOf(1)), abort.signal);
    const rejected = assertRejects(() => first, DOMException, "stopped");
    const waiting = h.cache.get(workflowId, d.load(snapshotOf(2)));
    await waitFor(
      () => Promise.resolve(d.releases.length >= 1),
      "the shared load to start",
    );
    abort.abort(new DOMException("stopped", "AbortError"));
    await rejected;
    d.releases[0]({ snapshot: snapshotOf(2), fromIndex: true });
    await waiting;
    assertEquals(d.releases.length, 1);
    const loads = spans.filter((s) => s.name === INDEX_LOAD_SPAN);
    assertEquals(loads.length, 2);
    assertEquals(
      loads.map((s) => s.attributes["run_index.joined_inflight"]).sort(),
      [false, true],
    );
  });
});

Deno.test("RunIndexCache: keeps an empty snapshot while there is no index file or records directory, and reloads when either appears", async () => {
  await withCapturedSpans(async (spans) => {
    const h = harness();
    const workflowId = crypto.randomUUID();
    const empty = RunIndexSnapshot.of([]);
    h.stamps.set(workflowId, { index: null, dirMtimeMs: null });
    assertStrictEquals(await h.cache.get(workflowId, h.load(empty)), empty);
    assertStrictEquals(
      await h.cache.get(workflowId, h.load(snapshotOf(1))),
      empty,
    );
    assertEquals(h.loads, 1);
    assertEquals(h.cache.runs, 0);
    assertEquals(spans.filter((s) => s.name === INDEX_LOAD_SPAN).length, 1);

    h.stamps.set(workflowId, { index: null, dirMtimeMs: OLD });
    const emptyDir = RunIndexSnapshot.of([]);
    assertStrictEquals(
      await h.cache.get(workflowId, h.load(emptyDir)),
      emptyDir,
    );
    assertStrictEquals(
      await h.cache.get(workflowId, h.load(snapshotOf(1))),
      emptyDir,
    );
    assertEquals(h.loads, 2);

    h.stamps.set(workflowId, stampAt(OLD, OLD));
    const indexed = snapshotOf(2);
    assertStrictEquals(await h.cache.get(workflowId, h.load(indexed)), indexed);
    assertEquals(h.loads, 3);
    assertEquals(h.cache.runs, 2);
  });
});

Deno.test("RunIndexCache: overlapping reads with no index file share one load of the empty snapshot", async () => {
  const h = harness();
  h.stamps.set("wf", { index: null, dirMtimeMs: OLD });
  const d = deferredLoads();
  const empty = RunIndexSnapshot.of([]);
  const reads = Array.from(
    { length: 4 },
    () => h.cache.get("wf", d.load(empty)),
  );
  await waitFor(
    () => Promise.resolve(d.releases.length >= 1),
    "the first read to start loading",
  );
  assertEquals(d.releases.length, 1);
  d.releases[0]({ snapshot: empty, fromIndex: true });
  for (const read of await Promise.all(reads)) assertStrictEquals(read, empty);
  assertEquals(d.releases.length, 1);
});

function positionAt(offset: number): RunIndexPosition {
  return {
    file: { mtimeMs: OLD, size: offset, ctimeMs: OLD, ino: 1 },
    offset,
    header: new Uint8Array(),
    anchor: new Uint8Array(),
  };
}

function followHarness(options: { now?: () => number } = {}) {
  const stamps = new Map<string, RunIndexStamp | undefined>();
  const followedFrom: number[] = [];
  let next: (from: FollowedRunIndex) => FollowedRunIndex | null = () => null;
  let loads = 0;
  const cache = new RunIndexCache({
    stamp: (id) => Promise.resolve(stamps.get(id)),
    follow: (_id, from) => {
      followedFrom.push(from.position.offset);
      return Promise.resolve(next(from));
    },
    now: options.now ?? (() => NOW),
  });
  const load = (snapshot: RunIndexSnapshot, offset = 100) =>
  (): Promise<
    LoadedRunIndex
  > => {
    loads++;
    return Promise.resolve({
      snapshot,
      fromIndex: true,
      position: positionAt(offset),
    });
  };
  return {
    cache,
    stamps,
    load,
    followedFrom,
    answer(fn: (from: FollowedRunIndex) => FollowedRunIndex | null) {
      next = fn;
    },
    get loads() {
      return loads;
    },
  };
}

Deno.test("RunIndexCache: a changed stamp follows the appended lines from the kept position, and the followed snapshot answers the next read", async () => {
  const h = followHarness();
  h.stamps.set("wf", stampAt(OLD, OLD));
  await h.cache.get("wf", h.load(snapshotOf(2)));

  const grown = snapshotOf(3);
  h.answer(() => ({ snapshot: grown, position: positionAt(150) }));
  h.stamps.set("wf", stampAt(OLD + 1, OLD + 1, 11));
  assertStrictEquals(await h.cache.get("wf", h.load(snapshotOf(9))), grown);
  assertStrictEquals(await h.cache.get("wf", h.load(snapshotOf(9))), grown);
  assertEquals(h.loads, 1);
  assertEquals(h.followedFrom, [100]);
  assertEquals(h.cache.runs, 3);

  h.stamps.set("wf", stampAt(OLD + 2, OLD + 2, 12));
  await h.cache.get("wf", h.load(snapshotOf(9)));
  assertEquals(h.followedFrom, [100, 150]);
});

Deno.test("RunIndexCache: a follow that cannot tell reads the index whole", async () => {
  const h = followHarness();
  h.stamps.set("wf", stampAt(OLD, OLD));
  await h.cache.get("wf", h.load(snapshotOf(2)));
  h.answer(() => null);
  h.stamps.set("wf", stampAt(OLD + 1, OLD));
  const whole = snapshotOf(4);
  assertStrictEquals(await h.cache.get("wf", h.load(whole, 200)), whole);
  assertEquals(h.loads, 2);
  assertEquals(h.cache.runs, 4);
});

Deno.test("RunIndexCache: a snapshot read inside the racy window, or while the stamp moved, is followed by the next read but never answers from its stamp", async () => {
  const h = followHarness();
  h.stamps.set("wf", stampAt(NOW - 500, NOW - 500));
  await h.cache.get("wf", h.load(snapshotOf(2)));
  assertEquals(h.cache.runs, 2);

  h.answer((from) => from);
  await h.cache.get("wf", h.load(snapshotOf(9)));
  await h.cache.get("wf", h.load(snapshotOf(9)));
  assertEquals(h.loads, 1);
  assertEquals(h.followedFrom, [100, 100]);

  const moved = followHarness();
  moved.stamps.set("wf", stampAt(OLD, OLD));
  await moved.cache.get("wf", () => {
    moved.stamps.set("wf", stampAt(OLD + 1, OLD + 1));
    return Promise.resolve({
      snapshot: snapshotOf(1),
      fromIndex: true,
      position: positionAt(100),
    });
  });
  moved.answer((from) => from);
  await moved.cache.get("wf", moved.load(snapshotOf(9)));
  assertEquals(moved.followedFrom, [100]);
  await moved.cache.get("wf", moved.load(snapshotOf(9)));
  assertEquals(moved.followedFrom, [100]);
});

Deno.test("RunIndexCache: a followed index is read whole again once the revalidation interval has passed", async () => {
  let now = NOW;
  const h = followHarness({ now: () => now });
  h.stamps.set("wf", stampAt(OLD, OLD));
  await h.cache.get("wf", h.load(snapshotOf(2)));
  h.answer((from) => ({ ...from, position: positionAt(120) }));

  now = NOW + RUN_INDEX_REVALIDATE_MS - 1;
  h.stamps.set("wf", stampAt(OLD + 1, OLD));
  await h.cache.get("wf", h.load(snapshotOf(2)));
  assertEquals(h.loads, 1);

  now = NOW + RUN_INDEX_REVALIDATE_MS;
  h.stamps.set("wf", stampAt(OLD + 2, OLD));
  await h.cache.get("wf", h.load(snapshotOf(2)));
  assertEquals(h.loads, 2);
  assertEquals(h.followedFrom, [100]);
});

Deno.test("RunIndexCache: a follow whose starting snapshot was replaced meanwhile is returned but not kept", async () => {
  const h = followHarness();
  h.stamps.set("wf", stampAt(OLD, OLD));
  await h.cache.get("wf", h.load(snapshotOf(2)));
  const followed = snapshotOf(3);
  h.answer(() => {
    h.cache.delete("wf");
    return { snapshot: followed, position: positionAt(150) };
  });
  h.stamps.set("wf", stampAt(OLD + 1, OLD));
  assertStrictEquals(await h.cache.get("wf", h.load(snapshotOf(9))), followed);
  assertEquals(h.cache.runs, 0);
  const whole = snapshotOf(4);
  assertStrictEquals(await h.cache.get("wf", h.load(whole)), whole);
  assertEquals(h.loads, 2);
});

Deno.test("RunIndexCache: a load without a position, or a cache without a follow, keeps today's whole reads", async () => {
  const h = followHarness();
  h.stamps.set("wf", stampAt(OLD, OLD));
  await h.cache.get(
    "wf",
    () => Promise.resolve({ snapshot: snapshotOf(2), fromIndex: true }),
  );
  h.stamps.set("wf", stampAt(OLD + 1, OLD));
  await h.cache.get("wf", h.load(snapshotOf(2)));
  assertEquals(h.followedFrom, []);
  assertEquals(h.loads, 1);
});

Deno.test("RunIndexCache: from a position stat'ed inside the racy window, only growth is followed, since a rewrite in place in the same tick keeps its fingerprint", async () => {
  const h = followHarness();
  h.stamps.set("wf", stampAt(OLD, OLD));
  const racyPosition: RunIndexPosition = {
    ...positionAt(100),
    file: { mtimeMs: NOW - 500, size: 100, ctimeMs: NOW - 500, ino: 1 },
  };
  await h.cache.get("wf", () => {
    return Promise.resolve({
      snapshot: snapshotOf(2),
      fromIndex: true,
      position: racyPosition,
    });
  });

  h.answer((from) => from);
  h.stamps.set("wf", stampAt(OLD + 1, OLD));
  const whole = snapshotOf(2);
  assertStrictEquals(await h.cache.get("wf", h.load(whole, 100)), whole);
  assertEquals(h.followedFrom, [100]);

  const racy = followHarness();
  racy.stamps.set("wf", stampAt(OLD, OLD));
  await racy.cache.get("wf", () =>
    Promise.resolve({
      snapshot: snapshotOf(2),
      fromIndex: true,
      position: racyPosition,
    }));
  const grown = snapshotOf(3);
  racy.answer(() => ({ snapshot: grown, position: positionAt(150) }));
  racy.stamps.set("wf", stampAt(OLD + 1, OLD));
  assertStrictEquals(
    await racy.cache.get("wf", racy.load(snapshotOf(9))),
    grown,
  );
  assertEquals(racy.loads, 0);
});
