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
import { assert } from "@std/assert";
import fc from "fast-check";
import { ActiveRun, type ProcessHost, STALE_TTL_MS } from "./active_run.ts";
import {
  judgeOwnerForCancel,
  judgeTrackedOwner,
  trackedOwnerGone,
} from "./tracked_owner.ts";

const startTime = fc.option(fc.constantFrom("t1", "t2", "t3"), {
  nil: undefined,
});
const instanceId = fc.option(fc.constantFrom("a", "b"), { nil: undefined });
const pid = fc.constantFrom(2, 3);

const scenario = fc.record({
  rowPid: pid,
  rowStart: startTime,
  rowInstance: instanceId,
  selfStart: startTime,
  selfInstance: instanceId,
  present: fc.boolean(),
  zombie: fc.boolean(),
  probedStart: startTime,
});

type Scenario = typeof scenario extends fc.Arbitrary<infer T> ? T : never;

function judge(s: Scenario): boolean {
  return trackedOwnerGone(
    {
      pid: s.rowPid,
      ownerStartTime: s.rowStart ?? null,
      instanceId: s.rowInstance,
    },
    {
      pid: 2,
      ...(s.selfStart !== undefined ? { startTime: s.selfStart } : {}),
      ...(s.selfInstance !== undefined ? { instanceId: s.selfInstance } : {}),
      probe: () => ({
        present: s.present,
        zombie: s.zombie,
        ...(s.probedStart !== undefined ? { startTime: s.probedStart } : {}),
      }),
    },
  );
}

Deno.test("trackedOwnerGone: another pid that is present and not a zombie is never gone without two differing start times", () => {
  fc.assert(
    fc.property(scenario, (s) => {
      fc.pre(s.rowPid !== 2 && s.present && !s.zombie);
      const proved = s.rowStart !== undefined &&
        s.probedStart !== undefined && s.rowStart !== s.probedStart;
      assert(judge(s) === proved);
    }),
  );
});

Deno.test("trackedOwnerGone: a row stamped with this process's start time is never gone", () => {
  fc.assert(
    fc.property(scenario, (s) => {
      fc.pre(s.rowPid === 2 && s.selfStart !== undefined);
      assert(!judge({ ...s, rowStart: s.selfStart }));
    }),
  );
});

Deno.test("trackedOwnerGone: a pid that is absent or a zombie is always gone", () => {
  fc.assert(
    fc.property(scenario, (s) => {
      fc.pre(s.rowPid !== 2 && (!s.present || s.zombie));
      assert(judge(s));
    }),
  );
});

const HERE: ProcessHost = { hostname: "h", hostIdentity: "h#pid:[1]" };
const NOW = Date.UTC(2026, 0, 1);

const placedRow = fc.record({
  pid,
  ownerStartTime: startTime,
  instanceId,
  status: fc.constantFrom("running" as const, "interrupted" as const),
  ageMs: fc.integer({ min: 0, max: 3 * STALE_TTL_MS }),
});

function rowIn(
  hostname: string,
  hostIdentity: string,
  r: typeof placedRow extends fc.Arbitrary<infer T> ? T : never,
): ActiveRun {
  return ActiveRun.fromData({
    id: "r",
    runKind: "workflow",
    modelType: null,
    methodName: null,
    workflowName: "wf",
    pid: r.pid,
    hostname,
    hostIdentity,
    ownerStartTime: r.ownerStartTime ?? null,
    instanceId: r.instanceId,
    startedAt: new Date(NOW - r.ageMs).toISOString(),
    heartbeatAt: new Date(NOW - r.ageMs).toISOString(),
    status: r.status,
  });
}

Deno.test("judgeTrackedOwner: an owner in another pid namespace is judged by its heartbeat alone, and its pid is never looked up", () => {
  fc.assert(
    fc.property(placedRow, (r) => {
      const verdict = judgeTrackedOwner(rowIn("h", "h#pid:[2]", r), {
        ...HERE,
        ownerGone: () => {
          throw new Error("looked up a pid of another namespace");
        },
      }, NOW);
      assert(verdict === (r.ageMs > STALE_TTL_MS ? "gone" : "live"));
    }),
  );
});

Deno.test("judgeTrackedOwner: an owner in this pid namespace is judged by its process, whatever its heartbeat", () => {
  fc.assert(
    fc.property(placedRow, fc.boolean(), (r, gone) => {
      const verdict = judgeTrackedOwner(rowIn("h", "h#pid:[1]", r), {
        ...HERE,
        ownerGone: () => gone,
      }, NOW);
      assert(verdict === (gone ? "gone" : "live"));
    }),
  );
});

Deno.test("judgeTrackedOwner: a row of another host is never judged", () => {
  fc.assert(
    fc.property(placedRow, (r) => {
      const verdict = judgeTrackedOwner(rowIn("other", "other#pid:[1]", r), {
        ...HERE,
        ownerGone: () => true,
      }, NOW);
      assert(verdict === "unjudged");
    }),
  );
});

Deno.test("judgeOwnerForCancel: an owner elsewhere is judged by its heartbeat alone, and one here is left to its process", () => {
  fc.assert(
    fc.property(
      placedRow,
      fc.constantFrom(["h", "h#pid:[2]"], ["other", "other#pid:[1]"]),
      (r, [host, identity]) => {
        assert(
          judgeOwnerForCancel(rowIn(host, identity, r), HERE, NOW) ===
            (r.ageMs > STALE_TTL_MS ? "gone_elsewhere" : "live_elsewhere"),
        );
        assert(
          judgeOwnerForCancel(rowIn("h", "h#pid:[1]", r), HERE, NOW) === "here",
        );
      },
    ),
  );
});
