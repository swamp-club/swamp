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
import fc from "fast-check";
import {
  type ActiveRun,
  ActiveRunRegistry,
  MAX_ENDED_RUN_EVENTS,
} from "./active_run_registry.ts";
import { RunEventBuffer } from "./run_event_buffer.ts";

const runId = fc.constantFrom("a", "b", "c", "d");
const command = fc.oneof(
  fc.record({
    kind: fc.constant("start" as const),
    runId,
    events: fc.constantFrom(0, 1, 7_000, 15_000),
  }),
  fc.record({ kind: fc.constant("end" as const), runId }),
  fc.record({ kind: fc.constant("park" as const), runId }),
  fc.record({ kind: fc.constant("rekey" as const), runId, to: runId }),
);

/** its length is all the registry reads of a buffer's events */
class SizedBuffer extends RunEventBuffer {
  constructor(readonly events: number) {
    super(1);
  }
  override get length(): number {
    return this.events;
  }
}

function run(runId: string, events: number): ActiveRun {
  return {
    runId,
    kind: "workflow-run",
    resourceName: "wf",
    buffer: new SizedBuffer(events),
    controller: new AbortController(),
    startedAt: new Date(0),
    completion: Promise.resolve(),
    principalId: null,
  };
}

Deno.test("ActiveRunRegistry property: ended runs stay within the bound and are never live, and an attach finds the latest run of an id", () => {
  fc.assert(
    fc.property(fc.array(command, { maxLength: 40 }), (commands) => {
      const reg = new ActiveRunRegistry();
      const live = new Map<string, ActiveRun>();
      let ended: ActiveRun[] = [];
      const forget = (id: string) => {
        ended = ended.filter((r) => r.runId !== id);
      };
      for (const c of commands) {
        const current = live.get(c.runId);
        if (c.kind === "start") {
          if (current !== undefined) continue;
          const next = run(c.runId, c.events);
          reg.register(next);
          live.set(c.runId, next);
          forget(c.runId);
        } else if (c.kind === "rekey") {
          const moves = current !== undefined && !live.has(c.to);
          assertEquals(reg.rekey(c.runId, c.to), moves);
          if (!moves) continue;
          live.delete(c.runId);
          live.set(c.to, reg.get(c.to)!);
          forget(c.to);
        } else {
          if (current !== undefined) {
            if (c.kind === "park") current.buffer.park();
            else current.buffer.finish({ kind: "done" });
          }
          reg.deregisterRetained(c.runId);
          if (current === undefined) continue;
          live.delete(c.runId);
          if (c.kind === "end") ended.push(current);
          while (
            ended.length > 1 &&
            ended.reduce((n, r) => n + r.buffer.length, 0) >
              MAX_ENDED_RUN_EVENTS
          ) ended.shift();
        }
        assertEquals(reg.size, live.size);
        for (const id of ["a", "b", "c", "d"]) {
          const expected = live.get(id) ?? ended.find((r) => r.runId === id);
          assert(reg.findForAttach(id) === expected);
          if (!live.has(id)) assertEquals(reg.cancel(id), false);
        }
      }
    }),
  );
});
