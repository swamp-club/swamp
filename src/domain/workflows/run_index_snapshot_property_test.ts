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
import fc from "fast-check";
import { type RunIndexChange, RunIndexSnapshot } from "./run_index_snapshot.ts";
import type { WorkflowRunSummary } from "./workflow_run_summary.ts";

const START = Date.UTC(2026, 0, 1);
// A narrow span so that runs often share a start time.
const SPAN = 20_000;

const arbSummaries = fc.array(
  fc.option(fc.integer({ min: START, max: START + SPAN }), { nil: undefined }),
  { maxLength: 80 },
).map((starts) =>
  starts.map((startMs, i): WorkflowRunSummary => ({
    id: `run-${i}`,
    workflowId: "wf",
    workflowName: "wf",
    status: "succeeded",
    ...(startMs !== undefined ? { startedAt: new Date(startMs) } : {}),
    tags: {},
    inputs: {},
  }))
);

const arbBound = fc.option(
  fc.integer({ min: START - 1000, max: START + SPAN + 1000 }),
  { nil: undefined },
);

function reference(
  summaries: WorkflowRunSummary[],
  sinceMs: number | undefined,
  untilMs: number | undefined,
): string[] {
  const bounded = sinceMs !== undefined || untilMs !== undefined;
  return summaries
    .filter((s) => {
      if (!bounded) return true;
      const ms = s.startedAt?.getTime();
      if (ms === undefined) return false;
      return (sinceMs === undefined || ms >= sinceMs) &&
        (untilMs === undefined || ms < untilMs);
    })
    .map((s, i) => ({ s, i }))
    .sort((a, b) =>
      (b.s.startedAt?.getTime() ?? 0) - (a.s.startedAt?.getTime() ?? 0) ||
      a.i - b.i
    )
    .map(({ s }) => s.id);
}

Deno.test("RunIndexSnapshot.between: equals filtering by the window then a stable newest-first sort", () => {
  fc.assert(
    fc.property(arbSummaries, arbBound, arbBound, (summaries, since, until) => {
      const expected = reference(summaries, since, until);
      const snapshot = RunIndexSnapshot.of(summaries);
      assertEquals(
        snapshot.between(since, until).map((r) => r.summary.id),
        expected,
      );
    }),
  );
});

Deno.test("RunIndexSnapshot.get: finds exactly the run with that id", () => {
  fc.assert(
    fc.property(arbSummaries, fc.nat(100), (summaries, n) => {
      const snapshot = RunIndexSnapshot.of(summaries);
      const id = `run-${n}`;
      assertEquals(
        snapshot.get(id.toUpperCase())?.summary.id,
        summaries.find((s) => s.id === id)?.id,
      );
    }),
  );
});

Deno.test("RunIndexSnapshot: newestStartMs is the latest start time", () => {
  fc.assert(
    fc.property(arbSummaries, (summaries) => {
      const starts = summaries.flatMap((s) =>
        s.startedAt ? [s.startedAt.getTime()] : []
      );
      assertEquals(
        RunIndexSnapshot.of(summaries).newestStartMs,
        starts.length > 0 ? Math.max(...starts) : undefined,
      );
    }),
  );
});

const arbChange: fc.Arbitrary<RunIndexChange> = fc.oneof(
  fc.record({
    id: fc.integer({ min: 0, max: 11 }),
    startMs: fc.option(fc.integer({ min: START, max: START + 5 }), {
      nil: undefined,
    }),
    status: fc.constantFrom("pending", "running", "suspended", "succeeded"),
  }).map(({ id, startMs, status }) => ({
    summary: {
      id: `run-${id}`,
      workflowId: "wf",
      workflowName: "wf",
      status,
      ...(startMs !== undefined ? { startedAt: new Date(startMs) } : {}),
      tags: {},
      inputs: {},
    },
  })),
  fc.integer({ min: 0, max: 11 }).map((id) => ({ removed: `run-${id}` })),
);

/** what an index read whole holds after the lines: a key set again keeps its place */
function wholeRead(lines: readonly RunIndexChange[]): RunIndexSnapshot {
  const entries: Record<string, WorkflowRunSummary> = {};
  for (const line of lines) {
    if ("removed" in line) delete entries[line.removed];
    else entries[line.summary.id] = line.summary;
  }
  return RunIndexSnapshot.of(Object.values(entries));
}

function shape(snapshot: RunIndexSnapshot) {
  return snapshot.runs.map((run) => ({
    id: run.summary.id,
    status: run.summary.status,
    startMs: run.startMs,
  }));
}

Deno.test("RunIndexSnapshot.applying: a snapshot followed through appended lines, a batch at a time, equals the index read whole", () => {
  fc.assert(
    fc.property(
      fc.array(arbChange, { maxLength: 30 }),
      fc.array(fc.array(arbChange, { maxLength: 10 }), { maxLength: 5 }),
      (written, batches) => {
        let followed = wholeRead(written);
        const lines = [...written];
        for (const batch of batches) {
          followed = followed.applying(batch);
          lines.push(...batch);
          const whole = wholeRead(lines);
          assertEquals(shape(followed), shape(whole));
          assertEquals(followed.size, whole.size);
          assertEquals(
            followed.between(START + 2, START + 4).map((r) => r.summary.id),
            whole.between(START + 2, START + 4).map((r) => r.summary.id),
          );
          assertEquals(
            [...followed.distinctStatuses].sort(),
            [...whole.distinctStatuses].sort(),
          );
          assertEquals(followed.newestStartMs, whole.newestStartMs);
        }
      },
    ),
  );
});
