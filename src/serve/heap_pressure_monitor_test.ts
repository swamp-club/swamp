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

import { assertEquals } from "@std/assert";
import {
  bundleReplacements,
  loadedBundleCounts,
  recordLoadedBundle,
} from "../domain/extensions/loaded_bundles.ts";
import { liveHeapBytes } from "../infrastructure/runtime/live_heap.ts";
import { ProcessRuntime } from "../infrastructure/runtime/process_runtime.ts";
import {
  HeapPressureMonitor,
  type HeapPressureReading,
} from "./heap_pressure_monitor.ts";

const MIB = 1024 * 1024;

// a heap_size_limit of 1096 MiB leaves 1000 MiB for the old generation
function harness(
  start: { raw: number; live: number | undefined; replaced: number },
) {
  let clock = 0;
  let nextId = 1;
  const pending = new Map<number, () => void>();
  const state = {
    ...start,
    pauseMs: 100,
    collections: 0,
    unrefed: 0,
    failRaw: false,
    freed: false,
  };
  const changes: HeapPressureReading[] = [];
  const restarts: HeapPressureReading[] = [];
  const errors: unknown[] = [];
  const monitor = new HeapPressureMonitor({
    heapUsedBytes: () => {
      if (state.failRaw) throw new Error("no reading");
      return state.raw * MIB;
    },
    heapSizeLimitBytes: () => 1096 * MIB,
    liveHeapBytes: () => {
      state.collections++;
      clock += state.pauseMs;
      return state.live === undefined ? undefined : state.live * MIB;
    },
    bundles: () => ({
      loaded: state.replaced + 1,
      replaced: state.freed ? 0 : state.replaced,
    }),
    bundleReplacements: () => state.replaced,
    onLevelChange: (reading) => changes.push(reading),
    onRestartNeeded: (reading) => restarts.push(reading),
    onError: (error) => errors.push(error),
    intervalMs: 1_000,
    now: () => clock,
    setTimeout: (fn) => {
      pending.set(nextId, fn);
      return nextId++;
    },
    clearTimeout: (id) => pending.delete(id),
    unrefTimer: () => state.unrefed++,
  });
  const tick = (count = 1) => {
    for (let i = 0; i < count; i++) {
      const [[id, fn]] = [...pending];
      pending.delete(id);
      clock += 1_000;
      fn();
    }
  };
  monitor.start();
  return { state, changes, restarts, errors, monitor, tick, pending };
}

Deno.test("HeapPressureMonitor: a raw heap below the warning line forces no collection", () => {
  const h = harness({ raw: 740, live: 740, replaced: 5 });
  h.tick(3);
  assertEquals(h.state.collections, 0);
  assertEquals(h.changes, []);
});

Deno.test("HeapPressureMonitor: garbage above the line raises nothing", () => {
  const h = harness({ raw: 950, live: 300, replaced: 5 });
  h.tick(5);
  assertEquals(h.changes, []);
  assertEquals(h.restarts, []);
});

Deno.test("HeapPressureMonitor: a full heap with no replaced bundle forces no collection", () => {
  const h = harness({ raw: 950, live: 950, replaced: 0 });
  h.tick(50);
  assertEquals(h.state.collections, 0);
  assertEquals(h.monitor.reading().level, "normal");
});

Deno.test("HeapPressureMonitor: collects once per newly replaced bundle, not per tick", () => {
  const h = harness({ raw: 850, live: 800, replaced: 1 });
  h.tick(50);
  assertEquals(h.state.collections, 1);
  h.state.replaced = 2;
  h.tick(50);
  assertEquals(h.state.collections, 2);
});

Deno.test("HeapPressureMonitor: rests twenty times as long as the last collection took", () => {
  const h = harness({ raw: 850, live: 800, replaced: 1 });
  h.state.pauseMs = 500;
  h.tick();
  assertEquals(h.state.collections, 1);
  h.state.replaced = 2;
  h.tick(9);
  assertEquals(h.state.collections, 1);
  h.tick();
  assertEquals(h.state.collections, 2);
});

Deno.test("HeapPressureMonitor: reports one change per level and asks for a restart on every critical tick", () => {
  const h = harness({ raw: 800, live: 760, replaced: 1 });
  h.tick(3);
  assertEquals(h.changes.map((c) => c.level), ["warning"]);
  assertEquals(h.restarts, []);
  Object.assign(h.state, { raw: 900, live: 870, replaced: 2 });
  h.tick(8);
  assertEquals(h.changes.map((c) => c.level), ["warning", "critical"]);
  const asked = h.restarts.length;
  assertEquals(asked > 1, true);
  h.tick();
  assertEquals(h.restarts.length, asked + 1);
  Object.assign(h.state, { raw: 950, live: 930, replaced: 3 });
  h.tick(8);
  assertEquals(h.changes.at(-1)?.level, "urgent");
  assertEquals(h.restarts.at(-1)?.level, "urgent");
});

Deno.test("HeapPressureMonitor: falls back to normal when the raw heap does", () => {
  const h = harness({ raw: 800, live: 760, replaced: 1 });
  h.tick();
  h.state.raw = 400;
  h.tick();
  assertEquals(h.changes.map((c) => c.level), ["warning", "normal"]);
});

Deno.test("HeapPressureMonitor: freed memory lowers the level and ends the restart requests", () => {
  const h = harness({ raw: 900, live: 870, replaced: 1 });
  h.tick(2);
  const asked = h.restarts.length;
  h.state.raw = 800;
  h.tick(3);
  assertEquals(h.changes.map((c) => c.level), ["critical", "warning"]);
  assertEquals(h.restarts.length, asked);
  h.state.raw = 900;
  h.tick(3);
  assertEquals(h.monitor.reading().level, "warning");
  assertEquals(h.state.collections, 1);
});

Deno.test("HeapPressureMonitor: a full heap whose replaced versions were all freed is not pressure", () => {
  const h = harness({ raw: 950, live: 950, replaced: 3 });
  h.state.freed = true;
  h.tick(5);
  assertEquals(h.state.collections, 1);
  assertEquals(h.changes, []);
  assertEquals(h.restarts, []);
});

Deno.test("HeapPressureMonitor: with no way to collect, a raw reading only warns", () => {
  const h = harness({ raw: 990, live: undefined, replaced: 1 });
  h.tick(5);
  assertEquals(h.changes.map((c) => c.level), ["warning"]);
  assertEquals(h.restarts, []);
});

Deno.test("HeapPressureMonitor: a failed check is reported and the next one still runs", () => {
  const h = harness({ raw: 800, live: 760, replaced: 1 });
  h.state.failRaw = true;
  h.tick();
  assertEquals(h.errors.length, 1);
  h.state.failRaw = false;
  h.tick();
  assertEquals(h.changes.map((c) => c.level), ["warning"]);
});

Deno.test("HeapPressureMonitor: stop is final and every timer is unref'd", () => {
  const h = harness({ raw: 100, live: 100, replaced: 0 });
  h.tick(2);
  assertEquals(h.state.unrefed, 3);
  h.monitor.stop();
  h.monitor.start();
  assertEquals(h.pending.size, 0);
});

Deno.test("HeapPressureMonitor: a reading names the live heap, the limit and the bundle counts", () => {
  const h = harness({ raw: 800, live: 760, replaced: 4 });
  assertEquals(h.monitor.reading().liveHeapBytes, null);
  h.tick();
  const { liveHeapReadAt, ...reading } = h.monitor.reading();
  assertEquals(typeof liveHeapReadAt, "string");
  assertEquals(reading, {
    level: "warning",
    liveHeapBytes: 760 * MIB,
    heapUsedBytes: 800 * MIB,
    heapLimitBytes: 1000 * MIB,
    loadedBundleVersions: 5,
    replacedBundleVersions: 4,
  });
});

Deno.test("HeapPressureMonitor: its own reading does not keep the versions its collection is to free", async () => {
  await new ProcessRuntime(crypto.randomUUID()).run(async () => {
    for (let v = 0; v < 5; v++) {
      recordLoadedBundle(`file:///ext.js?h=${v}`, { v });
    }
    // recording holds each version until this turn ends
    await new Promise((resolve) => setTimeout(resolve, 0));
    const pending: (() => void)[] = [];
    const levels: string[] = [];
    let forced = 0;
    const monitor = new HeapPressureMonitor({
      heapUsedBytes: () => 950 * MIB,
      heapSizeLimitBytes: () => 1096 * MIB,
      liveHeapBytes: () => {
        forced++;
        return liveHeapBytes() === undefined ? undefined : 950 * MIB;
      },
      bundles: loadedBundleCounts,
      bundleReplacements,
      onLevelChange: (reading) => levels.push(reading.level),
      onRestartNeeded: (reading) => levels.push(`restart ${reading.level}`),
      onError: (error) => levels.push(`${error}`),
      setTimeout: (fn) => pending.push(fn),
      clearTimeout: () => {},
      unrefTimer: () => {},
    });
    monitor.start();
    pending.shift()!();
    assertEquals([forced, levels], [1, []]);
  });
});
