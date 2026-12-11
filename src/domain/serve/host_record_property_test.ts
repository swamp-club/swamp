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
  HOST_STARTED_BY,
  HOST_STOP_REASONS,
  HostRecord,
} from "./host_record.ts";

const arbStart = fc.record({
  pid: fc.integer({ min: 1, max: 2 ** 22 }),
  processStart: fc.option(fc.string({ minLength: 1, maxLength: 20 }), {
    nil: undefined,
  }),
  version: fc.string({ minLength: 1, maxLength: 30 }),
  capabilities: fc.array(fc.string({ maxLength: 20 }), { maxLength: 4 }),
  address: fc.webUrl(),
  startedBy: fc.constantFrom(...HOST_STARTED_BY),
}).map(({ processStart, ...rest }) =>
  processStart === undefined ? rest : { ...rest, processStart }
);

type Step = "listening" | "stopping" | "stopped";
const arbSteps = fc.array(
  fc.tuple(
    fc.constantFrom<Step>("listening", "stopping", "stopped"),
    fc.constantFrom(...HOST_STOP_REASONS),
  ),
  { maxLength: 6 },
);

function walk(
  start: Parameters<typeof HostRecord.starting>[0],
  steps: readonly (readonly [Step, (typeof HOST_STOP_REASONS)[number]])[],
): HostRecord {
  let record = HostRecord.starting(start);
  for (const [step, reason] of steps) {
    try {
      record = step === "listening"
        ? record.listening()
        : step === "stopping"
        ? record.stopping(reason)
        : record.stopped(reason);
    } catch {
      // a refused move leaves the record as it was
    }
  }
  return record;
}

Deno.test("HostRecord: every reachable record round-trips through toJson and parse", () => {
  fc.assert(
    fc.property(arbStart, arbSteps, (start, steps) => {
      const record = walk(start, steps);
      const parsed = HostRecord.parse(record.toJson());
      assert(parsed.kind === "parsed");
      assertEquals(parsed.record.fields, record.fields);
    }),
  );
});

Deno.test("HostRecord: a stop reason is held exactly in stopping and stopped", () => {
  fc.assert(
    fc.property(arbStart, arbSteps, (start, steps) => {
      const record = walk(start, steps);
      const stops = record.state === "stopping" || record.state === "stopped";
      assertEquals(record.stopReason !== undefined, stops);
    }),
  );
});

Deno.test("HostRecord.judge: never live for a pid that is gone", () => {
  fc.assert(
    fc.property(
      arbStart,
      arbSteps,
      fc.option(fc.string({ minLength: 1 }), { nil: undefined }),
      (start, steps, startTime) => {
        const record = walk(start, steps);
        const verdict = record.judge(() => ({ present: false, startTime }));
        assertEquals(verdict, record.state === "stopped" ? "stopped" : "stale");
      },
    ),
  );
});
