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

import { assert, assertEquals, assertGreater } from "@std/assert";
import { RuntimeDataPoller } from "./runtime_data_poller.ts";
import { createSyncGate, withSyncGate } from "./sync_gate.ts";
import type {
  DatastoreSyncOptions,
  DatastoreSyncService,
} from "../domain/datastore/datastore_sync_service.ts";
import { waitFor } from "@swamp-club/swamp-testing";
import {
  assertPollCycleRoots,
  findSpan,
  isChildOf,
  withCapturedSpans,
} from "../infrastructure/tracing/span_test_helpers.ts";
import { withSpan } from "../infrastructure/tracing/mod.ts";

interface MockSyncService extends DatastoreSyncService {
  pullCalls: DatastoreSyncOptions[];
  pullResult: number | void;
  pullDelay: number;
  pullError: Error | null;
}

function createMockSyncService(
  overrides: Partial<
    Pick<MockSyncService, "pullResult" | "pullDelay" | "pullError">
  > = {},
): MockSyncService {
  const mock: MockSyncService = {
    pullCalls: [],
    pullResult: overrides.pullResult ?? 0,
    pullDelay: overrides.pullDelay ?? 0,
    pullError: overrides.pullError ?? null,
    async pullChanged(options?: DatastoreSyncOptions): Promise<number | void> {
      mock.pullCalls.push(options ?? {});
      if (mock.pullDelay > 0) {
        await new Promise<void>((r) => setTimeout(r, mock.pullDelay));
      }
      if (mock.pullError) {
        throw mock.pullError;
      }
      return mock.pullResult;
    },
    pushChanged(): Promise<number | void> {
      return Promise.resolve(0);
    },
    async markDirty(): Promise<void> {},
  };
  return mock;
}

function createCallbackTrackers() {
  const state = { catalogInvalidateCalls: 0 };
  return {
    state,
    catalogInvalidate: () => {
      state.catalogInvalidateCalls++;
    },
  };
}

Deno.test("RuntimeDataPoller: start and stop lifecycle completes cleanly", async () => {
  const sync = createMockSyncService();
  const { catalogInvalidate } = createCallbackTrackers();

  const poller = new RuntimeDataPoller({
    syncService: sync,
    catalogInvalidate,
    pollIntervalMs: 50,
  });

  poller.start();
  await new Promise<void>((r) => setTimeout(r, 10));
  await poller.stop();
});

Deno.test("RuntimeDataPoller: pullChanged is called with subdirs data and auto-definitions", async () => {
  const sync = createMockSyncService();
  const { catalogInvalidate } = createCallbackTrackers();

  const poller = new RuntimeDataPoller({
    syncService: sync,
    catalogInvalidate,
    pollIntervalMs: 30,
  });

  poller.start();
  await waitFor(() => sync.pullCalls.length >= 1, "at least one pull");
  await poller.stop();

  const call = sync.pullCalls[0];
  assertEquals(call.subdirs, ["data", "auto-definitions"]);
});

Deno.test("RuntimeDataPoller: namespace is passed through to pullChanged", async () => {
  const sync = createMockSyncService();
  const { catalogInvalidate } = createCallbackTrackers();

  const poller = new RuntimeDataPoller({
    syncService: sync,
    catalogInvalidate,
    pollIntervalMs: 30,
    namespace: "test-namespace",
  });

  poller.start();
  await waitFor(() => sync.pullCalls.length >= 1, "at least one pull");
  await poller.stop();

  assertEquals(sync.pullCalls[0].namespace, "test-namespace");
});

Deno.test("RuntimeDataPoller: invalidates catalog when pullChanged returns count > 0", async () => {
  const sync = createMockSyncService({ pullResult: 3 });
  const { state, catalogInvalidate } = createCallbackTrackers();

  const poller = new RuntimeDataPoller({
    syncService: sync,
    catalogInvalidate,
    pollIntervalMs: 30,
  });

  poller.start();
  await waitFor(
    () => state.catalogInvalidateCalls >= 1,
    "catalog invalidation",
  );
  await poller.stop();

  assertGreater(state.catalogInvalidateCalls, 0);
});

Deno.test("RuntimeDataPoller: does not invalidate catalog when pullChanged returns 0", async () => {
  const sync = createMockSyncService({ pullResult: 0 });
  const { state, catalogInvalidate } = createCallbackTrackers();

  const poller = new RuntimeDataPoller({
    syncService: sync,
    catalogInvalidate,
    pollIntervalMs: 30,
  });

  poller.start();
  await waitFor(() => sync.pullCalls.length >= 2, "at least two pulls");
  await poller.stop();

  assertEquals(state.catalogInvalidateCalls, 0);
});

Deno.test("RuntimeDataPoller: does not invalidate catalog when pullChanged returns void", async () => {
  const sync = createMockSyncService({ pullResult: undefined });
  const { state, catalogInvalidate } = createCallbackTrackers();

  const poller = new RuntimeDataPoller({
    syncService: sync,
    catalogInvalidate,
    pollIntervalMs: 30,
  });

  poller.start();
  await waitFor(() => sync.pullCalls.length >= 2, "at least two pulls");
  await poller.stop();

  assertEquals(state.catalogInvalidateCalls, 0);
});

Deno.test("RuntimeDataPoller: survives pullChanged throwing an error", async () => {
  const sync = createMockSyncService({
    pullError: new Error("network timeout"),
  });
  const { catalogInvalidate } = createCallbackTrackers();

  const poller = new RuntimeDataPoller({
    syncService: sync,
    catalogInvalidate,
    pollIntervalMs: 30,
  });

  poller.start();
  await waitFor(() => sync.pullCalls.length >= 2, "at least two pulls");
  await poller.stop();

  assertGreater(sync.pullCalls.length, 1);
});

Deno.test("RuntimeDataPoller: serializes pulls — skips tick while pulling", async () => {
  const sync = createMockSyncService({ pullDelay: 100 });
  const { catalogInvalidate } = createCallbackTrackers();

  const poller = new RuntimeDataPoller({
    syncService: sync,
    catalogInvalidate,
    pollIntervalMs: 20,
  });

  poller.start();
  await new Promise<void>((r) => setTimeout(r, 200));
  await poller.stop();

  assertEquals(sync.pullCalls.length <= 3, true);
});

Deno.test("RuntimeDataPoller: double start does not create duplicate timers", async () => {
  const sync = createMockSyncService();
  const { catalogInvalidate } = createCallbackTrackers();

  const poller = new RuntimeDataPoller({
    syncService: sync,
    catalogInvalidate,
    pollIntervalMs: 30,
  });

  poller.start();
  poller.start();

  await waitFor(() => sync.pullCalls.length >= 2, "at least two pulls");
  const countAfterDoubleStart = sync.pullCalls.length;
  await poller.stop();

  assertEquals(countAfterDoubleStart <= 5, true);
});

Deno.test("RuntimeDataPoller: stop awaits pending pull before returning", async () => {
  let pullCompleted = false;
  const sync = createMockSyncService({ pullDelay: 80 });
  const originalPull = sync.pullChanged.bind(sync);
  sync.pullChanged = async (options?: DatastoreSyncOptions) => {
    const result = await originalPull(options);
    pullCompleted = true;
    return result;
  };

  const { catalogInvalidate } = createCallbackTrackers();

  const poller = new RuntimeDataPoller({
    syncService: sync,
    catalogInvalidate,
    pollIntervalMs: 20,
  });

  poller.start();
  await waitFor(() => sync.pullCalls.length >= 1, "at least one pull");
  await poller.stop();

  assertEquals(pullCompleted, true);
});

Deno.test("RuntimeDataPoller: respects custom pollIntervalMs", async () => {
  const sync = createMockSyncService();
  const { catalogInvalidate } = createCallbackTrackers();

  const poller = new RuntimeDataPoller({
    syncService: sync,
    catalogInvalidate,
    pollIntervalMs: 80,
  });

  poller.start();
  await new Promise<void>((r) => setTimeout(r, 50));
  assertEquals(sync.pullCalls.length, 0);

  await new Promise<void>((r) => setTimeout(r, 70));
  assertEquals(sync.pullCalls.length, 1);

  await poller.stop();
});

Deno.test("RuntimeDataPoller: stop on never-started poller is a no-op", async () => {
  const sync = createMockSyncService();
  const { catalogInvalidate } = createCallbackTrackers();

  const poller = new RuntimeDataPoller({
    syncService: sync,
    catalogInvalidate,
  });

  await poller.stop();
  assertEquals(sync.pullCalls.length, 0);
});

Deno.test("RuntimeDataPoller: can be restarted after stop", async () => {
  const sync = createMockSyncService();
  const { catalogInvalidate } = createCallbackTrackers();

  const poller = new RuntimeDataPoller({
    syncService: sync,
    catalogInvalidate,
    pollIntervalMs: 30,
  });

  poller.start();
  await waitFor(() => sync.pullCalls.length >= 1, "at least one pull");
  await poller.stop();

  const countAfterFirstRun = sync.pullCalls.length;

  poller.start();
  await waitFor(
    () => sync.pullCalls.length > countAfterFirstRun,
    "pulls resume after restart",
  );
  await poller.stop();

  assertGreater(sync.pullCalls.length, countAfterFirstRun);
});

Deno.test("RuntimeDataPoller: without namespace, pullChanged options omit namespace", async () => {
  const sync = createMockSyncService();
  const { catalogInvalidate } = createCallbackTrackers();

  const poller = new RuntimeDataPoller({
    syncService: sync,
    catalogInvalidate,
    pollIntervalMs: 30,
  });

  poller.start();
  await waitFor(() => sync.pullCalls.length >= 1, "at least one pull");
  await poller.stop();

  assertEquals(sync.pullCalls[0].namespace, undefined);
});

Deno.test("RuntimeDataPoller: pull holds the sync gate, so it cannot interleave a mutation", async () => {
  const sync = createMockSyncService();
  const { catalogInvalidate } = createCallbackTrackers();
  const gate = createSyncGate();

  const poller = new RuntimeDataPoller({
    syncService: sync,
    syncGate: gate,
    catalogInvalidate,
    pollIntervalMs: 1,
  });

  const order: string[] = [];
  // A handler's mutation+push unit. The poller fires every 1ms while this
  // runs, so every one of those attempts must queue behind the gate.
  const mutation = withSyncGate(gate, async () => {
    order.push("mutation:start");
    await new Promise<void>((r) => setTimeout(r, 25));
    order.push(`pulls-during-mutation:${sync.pullCalls.length}`);
    order.push("mutation:end");
  });

  poller.start();
  await mutation;
  await waitFor(
    () => sync.pullCalls.length >= 1,
    "poller pulled once the gate was free",
  );
  await poller.stop();

  assertEquals(order, [
    "mutation:start",
    "pulls-during-mutation:0",
    "mutation:end",
  ]);
  // gatedPull bounds the pull so a hung extension cannot hold the gate.
  assertEquals(typeof sync.pullCalls[0].signal, "object");
});

Deno.test("RuntimeDataPoller: each poll cycle is the root of its own trace", async () => {
  const sync = createMockSyncService();
  const pull = sync.pullChanged.bind(sync);
  sync.pullChanged = (options) =>
    withSpan("swamp.datastore.sync", {}, () => pull(options));

  await withCapturedSpans(async (spans) => {
    await withSpan("swamp.cli", {}, async () => {
      const { catalogInvalidate } = createCallbackTrackers();
      const poller = new RuntimeDataPoller({
        syncService: sync,
        catalogInvalidate,
        pollIntervalMs: 30,
      });
      poller.start();
      await waitFor(
        () => spans.filter((s) => s.name === "swamp.serve.poll").length >= 2,
        "two poll cycles",
      );
      await poller.stop();
    });

    const cycles = assertPollCycleRoots(
      spans,
      "runtime_data",
      findSpan(spans, "swamp.cli"),
    );
    const syncSpans = spans.filter((s) => s.name === "swamp.datastore.sync");
    assert(syncSpans.length >= 2);
    for (const syncSpan of syncSpans) {
      assert(cycles.some((cycle) => isChildOf(syncSpan, cycle)));
    }
  });
});

Deno.test("RuntimeDataPoller: a poll cycle that invalidates the catalog says so on its span", async () => {
  const changed = createMockSyncService({ pullResult: 2 });
  const unchanged = createMockSyncService({ pullResult: 0 });
  await withCapturedSpans(async (spans) => {
    for (const sync of [changed, unchanged]) {
      const { catalogInvalidate } = createCallbackTrackers();
      const poller = new RuntimeDataPoller({
        syncService: sync,
        catalogInvalidate,
        pollIntervalMs: 30,
      });
      const before = spans.length;
      poller.start();
      await waitFor(
        () => spans.slice(before).some((s) => s.name === "swamp.serve.poll"),
        "one poll cycle",
      );
      await poller.stop();
    }
    const marked = spans.filter((s) => s.name === "swamp.serve.poll").map((
      s,
    ) => s.attributes["swamp.serve.poll.catalog_invalidated"] === true);
    assert(marked.includes(true), "the changed pull marks its cycle");
    assert(marked.includes(false), "an unchanged pull does not");
  });
});

Deno.test("RuntimeDataPoller.setPollIntervalMs: a running poller re-arms at the reloaded interval", async () => {
  const sync = createMockSyncService();
  const { catalogInvalidate } = createCallbackTrackers();
  const poller = new RuntimeDataPoller({
    syncService: sync,
    catalogInvalidate,
    pollIntervalMs: 3_600_000,
  });
  poller.start();
  try {
    poller.setPollIntervalMs(10);
    await waitFor(() => sync.pullCalls.length >= 2, "two polls at 10ms");
  } finally {
    await poller.stop();
  }
});

Deno.test("RuntimeDataPoller.setPollIntervalMs: a stopped poller stays stopped", async () => {
  const sync = createMockSyncService();
  const { catalogInvalidate } = createCallbackTrackers();
  const poller = new RuntimeDataPoller({
    syncService: sync,
    catalogInvalidate,
    pollIntervalMs: 3_600_000,
  });
  poller.setPollIntervalMs(10);
  poller.start();
  await poller.stop();
  poller.setPollIntervalMs(5);
  assertEquals(sync.pullCalls.length, 0);
});

Deno.test("RuntimeDataPoller: runs onPulled after a pull that changed files, outside the sync gate", async () => {
  const sync = createMockSyncService({ pullResult: 2 });
  const gate = createSyncGate();
  const { catalogInvalidate } = createCallbackTrackers();
  let hookRuns = 0;
  let gateFreeDuringHook = false;
  const poller = new RuntimeDataPoller({
    syncService: sync,
    syncGate: gate,
    catalogInvalidate,
    onPulled: async (changedFiles) => {
      assertEquals(changedFiles, 2);
      hookRuns++;
      // an exclusive turn would wait forever if the hook still held the gate
      await withSyncGate(gate, () => {
        gateFreeDuringHook = true;
        return Promise.resolve();
      });
    },
    pollIntervalMs: 30,
  });

  poller.start();
  await waitFor(() => hookRuns >= 1 && gateFreeDuringHook, "onPulled ran");
  await poller.stop();
  assert(gateFreeDuringHook);
});

Deno.test("RuntimeDataPoller: runs onPulled after a pull that changed nothing, and not after a failed one", async () => {
  const sync = createMockSyncService({ pullResult: 0 });
  const { state, catalogInvalidate } = createCallbackTrackers();
  let hookRuns = 0;
  const poller = new RuntimeDataPoller({
    syncService: sync,
    catalogInvalidate,
    onPulled: () => {
      hookRuns++;
      return Promise.resolve();
    },
    pollIntervalMs: 30,
  });

  poller.start();
  await waitFor(() => hookRuns >= 1, "onPulled after a quiet pull");
  sync.pullError = new Error("bucket down");
  const before = sync.pullCalls.length;
  const runsBefore = hookRuns;
  await waitFor(() => sync.pullCalls.length >= before + 2, "two failed pulls");
  await poller.stop();
  assertEquals(state.catalogInvalidateCalls, 0);
  assert(hookRuns <= runsBefore + 1, "a failed pull runs no hook");
});

Deno.test("RuntimeDataPoller: stop waits for a running onPulled", async () => {
  const sync = createMockSyncService({ pullResult: 1 });
  const { catalogInvalidate } = createCallbackTrackers();
  const release = Promise.withResolvers<void>();
  let started = false;
  let finished = false;
  const poller = new RuntimeDataPoller({
    syncService: sync,
    catalogInvalidate,
    onPulled: async () => {
      started = true;
      await release.promise;
      finished = true;
    },
    pollIntervalMs: 30,
  });

  poller.start();
  await waitFor(() => started, "onPulled started");
  const stopping = poller.stop();
  release.resolve();
  await stopping;
  assert(finished);
});

Deno.test("RuntimeDataPoller: pulls skipped for a busy gate, and one a stop ends, run no onPulled", async () => {
  const sync = createMockSyncService({ pullResult: 0 });
  const gate = createSyncGate();
  const { catalogInvalidate } = createCallbackTrackers();
  let hookRuns = 0;
  const poller = new RuntimeDataPoller({
    syncService: sync,
    syncGate: gate,
    catalogInvalidate,
    onPulled: () => {
      hookRuns++;
      return Promise.resolve();
    },
    pollIntervalMs: 30,
  });
  const release = Promise.withResolvers<void>();
  const holding = withSyncGate(gate, () => release.promise);

  poller.start();
  // a queued waiter appears only after the skipped cycles escalate
  await waitFor(() => gate.waiters >= 1, "the poller queued after skips");
  await poller.stop();
  release.resolve();
  await holding;
  assertEquals(sync.pullCalls.length, 0);
  assertEquals(hookRuns, 0);
});
