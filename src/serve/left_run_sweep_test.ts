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
import { hostname } from "node:os";
import type { RunTrackerRepository } from "../domain/models/run_tracker_repository.ts";
import { ActiveRun, type ActiveRunData } from "../domain/models/active_run.ts";
import {
  instanceHeartbeatAlive,
  LeftRunSweep,
  type LeftRunSweepDeps,
  settleMethodRunsLeftAtBoot,
} from "./left_run_sweep.ts";

// three passes of the injected interval make up the stale TTL
const PASSES = 3;
const LONG_AGO = "2026-01-01T00:00:00.000Z";

function row(over: Partial<ActiveRunData> = {}): ActiveRun {
  return ActiveRun.fromData({
    id: "run",
    runKind: "workflow",
    modelType: null,
    methodName: null,
    workflowName: "wf",
    pid: 1,
    hostname: "h",
    hostIdentity: "h#pid:[2]",
    instanceId: "gone",
    startedAt: LONG_AGO,
    heartbeatAt: LONG_AGO,
    status: "running",
    ...over,
  });
}

function methodRow(id: string, host: string, pid: number): ActiveRun {
  return row({
    id,
    pid,
    hostname: host,
    hostIdentity: null,
    runKind: "model_method",
    modelType: "command/shell",
    methodName: "execute",
  });
}

function sweepOver(
  rows: () => ActiveRun[],
  over: Partial<LeftRunSweepDeps> = {},
) {
  const settledRuns: string[] = [];
  const settledMethods: string[][] = [];
  const sweep = new LeftRunSweep({
    instanceId: "this-serve",
    here: () => ({ hostname: "h", hostIdentity: "h#pid:[1]" }),
    runTracker: {
      findUnsettled: rows,
      interruptUnmoved: () => true,
      markSettled: () => {},
    },
    settleRun: (r) => {
      settledRuns.push(r.id);
      return Promise.resolve({ workflowId: "wf-id", runId: r.id });
    },
    settleMethodRuns: (r) => {
      settledMethods.push(r.map(({ id }) => id));
      return Promise.resolve();
    },
    staleTtlMs: PASSES,
    intervalMs: 1,
    ...over,
  });
  const passes = async (count: number) => {
    for (let i = 0; i < count; i++) await sweep.pass();
  };
  return { sweep, passes, settledRuns, settledMethods };
}

Deno.test("LeftRunSweep: an old heartbeat alone settles nothing; the sweep must watch it stay still", async () => {
  const s = sweepOver(() => [row()]);
  await s.passes(PASSES);
  assertEquals(s.settledRuns, []);
  await s.passes(1);
  assertEquals(s.settledRuns, ["run"]);
});

Deno.test("LeftRunSweep: a heartbeat that moves starts the count again", async () => {
  let beat = LONG_AGO;
  const s = sweepOver(() => [row({ heartbeatAt: beat })]);
  await s.passes(PASSES);
  beat = "2026-01-01T00:00:30.000Z";
  await s.passes(PASSES);
  assertEquals(s.settledRuns, []);
  await s.passes(1);
  assertEquals(s.settledRuns, ["run"]);
});

Deno.test("LeftRunSweep: a run and its steps are settled in one pass, and not while any row of the owner moves", async () => {
  let stepBeat = 0;
  let moving = true;
  const s = sweepOver(() => {
    if (moving) stepBeat++;
    return [
      row(),
      row({
        id: "step",
        runKind: "model_method",
        heartbeatAt: new Date(stepBeat).toISOString(),
      }),
    ];
  });
  await s.passes(PASSES * 3);
  assertEquals([s.settledRuns, s.settledMethods], [[], []]);
  moving = false;
  await s.passes(PASSES);
  assertEquals([s.settledRuns, s.settledMethods], [["run"], [["step"]]]);
});

Deno.test("LeftRunSweep: rows of this pid namespace and of this serve are not its to settle", async () => {
  const s = sweepOver(() => [
    row({ id: "here", hostIdentity: "h#pid:[1]" }),
    row({ id: "own", instanceId: "this-serve" }),
    row({ id: "other-host", hostname: "h2", hostIdentity: "h2#pid:[1]" }),
  ]);
  await s.passes(PASSES + 1);
  assertEquals(s.settledRuns, ["other-host"]);
});

Deno.test("LeftRunSweep: a row another command already reaped is settled too", async () => {
  const s = sweepOver(() => [row({ status: "interrupted" })]);
  await s.passes(PASSES + 1);
  assertEquals(s.settledRuns, ["run"]);
});

Deno.test("LeftRunSweep: nothing is settled when the owner beats or another process takes a row at the last moment", async () => {
  const s = sweepOver(() => [row()], {
    runTracker: {
      findUnsettled: () => [row()],
      interruptUnmoved: () => false,
      markSettled: () => {},
    },
  });
  await s.passes(PASSES * 3);
  assertEquals(s.settledRuns, []);
});

Deno.test("LeftRunSweep: an instance whose control-plane heartbeat is live is left alone", async () => {
  const s = sweepOver(() => [row()], {
    instanceAlive: (id) => Promise.resolve(id === "gone"),
  });
  await s.passes(PASSES * 3);
  assertEquals(s.settledRuns, []);
});

Deno.test("LeftRunSweep: a failed settle is retried after another stale TTL and does not stop the other owners", async () => {
  let failures = 0;
  const settled: string[] = [];
  const s = sweepOver(() => [row({ id: "bad" }), row({ id: "good", pid: 2 })], {
    settleRun: (r) => {
      if (r.id === "bad" && failures++ === 0) {
        return Promise.reject(new Error("lock timeout"));
      }
      settled.push(r.id);
      return Promise.resolve(undefined);
    },
  });
  await s.passes(PASSES + 1);
  assertEquals(settled, ["good"]);
  await s.passes(PASSES + 1);
  assertEquals(settled.includes("bad"), true);
});

Deno.test("LeftRunSweep: a run settled in a pass is still reported when its steps could not be", async () => {
  const step = { id: "step", runKind: "model_method" as const };
  const s = sweepOver(() => [row(), row(step)], {
    settleMethodRuns: () => Promise.reject(new Error("disk full")),
  });
  await s.passes(PASSES);
  assertEquals((await s.sweep.pass()).map(({ runId }) => runId), ["run"]);
});

Deno.test("instanceHeartbeatAlive: only a missing, stopped or stale heartbeat says gone", async () => {
  const encode = (value: unknown) =>
    new TextEncoder().encode(JSON.stringify(value));
  const record = {
    instanceId: "a",
    startedAt: LONG_AGO,
    heartbeatAt: new Date().toISOString(),
    hostname: "h",
    pid: 1,
  };
  const alive = (get: () => Promise<Uint8Array | null>) =>
    instanceHeartbeatAlive({ get })("a");

  assertEquals(await alive(() => Promise.resolve(null)), false);
  assertEquals(await alive(() => Promise.resolve(encode(record))), true);
  assertEquals(
    await alive(() =>
      Promise.resolve(encode({ ...record, heartbeatAt: LONG_AGO }))
    ),
    false,
  );
  assertEquals(
    await alive(() =>
      Promise.resolve(encode({ ...record, stoppedAt: record.heartbeatAt }))
    ),
    false,
  );
  assertEquals(await alive(() => Promise.reject(new Error("down"))), true);
});

Deno.test("settleMethodRunsLeftAtBoot: an output that cannot be read does not hold back the other owners' steps", async () => {
  const reads: string[][] = [];
  const settled = await settleMethodRunsLeftAtBoot({
    outputRepo: {
      findByIds: (_type, _method, ids) => {
        reads.push([...ids]);
        return Promise.reject(new Error("unreadable"));
      },
      save: () => Promise.resolve(),
    },
    runTracker: {
      findUnsettled: () => [methodRow("foreign", "h", 1)],
      findAll: () => [methodRow("dead-here", hostname(), 2147483647)],
    } as unknown as RunTrackerRepository,
    instanceId: "this-serve",
    reapedAtBoot: new Set(),
    judgeForeignRows: true,
  });
  assertEquals([settled, reads], [[], [["foreign"], ["dead-here"]]]);
});
