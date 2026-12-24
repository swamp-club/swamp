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
import type { HeapPressureReading } from "./heap_pressure_monitor.ts";
import {
  HeapPressureRestart,
  type HeapPressureRestartDeps,
} from "./heap_pressure_restart.ts";

function reading(level: HeapPressureReading["level"]): HeapPressureReading {
  return {
    level,
    liveHeapBytes: 900,
    liveHeapReadAt: "2026-01-01T00:00:00.000Z",
    heapUsedBytes: 900,
    heapLimitBytes: 1000,
    loadedBundleVersions: 3,
    replacedBundleVersions: 2,
  };
}

function harness(overrides: Partial<HeapPressureRestartDeps> = {}) {
  const calls = { restarts: 0, turns: 0 };
  const restart = new HeapPressureRestart({
    enabled: () => true,
    shuttingDown: () => false,
    restart: () => {
      calls.restarts++;
      return Promise.resolve();
    },
    ...overrides,
    takeTurn: () => {
      calls.turns++;
      return overrides.takeTurn?.() ?? Promise.resolve(true);
    },
  });
  return { restart, calls };
}

Deno.test("HeapPressureRestart: critical restarts once the turn is taken", async () => {
  const { restart, calls } = harness();
  await restart.restartNeeded(reading("critical"));
  assertEquals(calls, { restarts: 1, turns: 1 });
});

Deno.test("HeapPressureRestart: does nothing unless opted in", async () => {
  const { restart, calls } = harness({ enabled: () => false });
  await restart.restartNeeded(reading("critical"));
  await restart.restartNeeded(reading("urgent"));
  assertEquals(calls, { restarts: 0, turns: 0 });
});

Deno.test("HeapPressureRestart: waits while a peer has the turn", async () => {
  const { restart, calls } = harness({
    takeTurn: () => Promise.resolve(false),
  });
  await restart.restartNeeded(reading("critical"));
  await restart.restartNeeded(reading("critical"));
  assertEquals(calls, { restarts: 0, turns: 2 });
});

Deno.test("HeapPressureRestart: a store failure waits instead of restarting", async () => {
  const { restart, calls } = harness({
    takeTurn: () => Promise.reject(new Error("store down")),
  });
  await restart.restartNeeded(reading("critical"));
  assertEquals(calls.restarts, 0);
});

Deno.test("HeapPressureRestart: urgent goes without a turn, even while one is being asked for", async () => {
  const turn = Promise.withResolvers<boolean>();
  const { restart, calls } = harness({ takeTurn: () => turn.promise });
  const asking = restart.restartNeeded(reading("critical"));
  await restart.restartNeeded(reading("critical"));
  assertEquals(calls, { restarts: 0, turns: 1 });
  await restart.restartNeeded(reading("urgent"));
  assertEquals(calls, { restarts: 1, turns: 1 });
  turn.resolve(false);
  await asking;
  assertEquals(calls.restarts, 1);
});

Deno.test("HeapPressureRestart: a stop that begins while asking for a turn stays a stop", async () => {
  let shuttingDown = false;
  const turn = Promise.withResolvers<boolean>();
  const { restart, calls } = harness({
    shuttingDown: () => shuttingDown,
    takeTurn: () => turn.promise,
  });
  const asking = restart.restartNeeded(reading("critical"));
  shuttingDown = true;
  turn.resolve(true);
  await asking;
  assertEquals(calls.restarts, 0);
});
