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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import fc from "fast-check";
import type {
  DirectRun,
  DirectRunGroup,
} from "../../domain/models/direct_run.ts";
import type { ExecutionStatus } from "../../domain/models/model_output.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { RunIndexSnapshot } from "../../domain/workflows/run_index_snapshot.ts";
import type { WorkflowRunSummary } from "../../domain/workflows/workflow_run_summary.ts";
import { createLibSwampContext } from "../context.ts";
import { collect } from "../testing.ts";
import {
  executionSearch,
  type ExecutionSearchEvent,
  type ExecutionSearchInput,
} from "./search.ts";

const TYPE = ModelType.create("test/model");
const EPOCH = Date.UTC(2026, 0, 1);
const HOUR = 60 * 60 * 1000;

const rowArb = fc.record({
  kind: fc.constantFrom("workflow" as const, "behavior" as const),
  /** the workflow, or the behavior's method */
  what: fc.constantFrom("alpha", "beta", "gamma"),
  status: fc.constantFrom<ExecutionStatus>("succeeded", "failed", "cancelled"),
  at: fc.integer({ min: 0, max: 40 }),
  durationMs: fc.integer({ min: 1, max: 1000 }),
});
type Row = typeof rowArb extends fc.Arbitrary<infer T> ? T : never;

function snapshotOf(rows: readonly (Row & { id: string })[], what: string) {
  return RunIndexSnapshot.of(
    rows.filter((row) => row.kind === "workflow" && row.what === what)
      .map((row) => ({
        id: row.id,
        workflowId: what,
        workflowName: what,
        status: row.status,
        startedAt: new Date(EPOCH + row.at * HOUR / 4),
        completedAt: new Date(EPOCH + row.at * HOUR / 4 + row.durationMs),
      } as WorkflowRunSummary)),
  );
}

async function search(
  rows: readonly (Row & { id: string })[],
  input: ExecutionSearchInput,
  readable?: ReadonlySet<string>,
): Promise<ExecutionSearchEvent> {
  const groups = new Map<string, DirectRunGroup>();
  const runs: DirectRun[] = rows.filter((row) => row.kind === "behavior")
    .map((row) => {
      const group = groups.get(row.what) ??
        { type: TYPE, definitionId: "gone", methodName: row.what };
      groups.set(row.what, group);
      return {
        id: row.id,
        group,
        status: row.status,
        startedMs: EPOCH + row.at * HOUR / 4,
        durationMs: row.durationMs,
      };
    }).sort((a, b) => b.startedMs - a.startedMs);
  const events = await collect<ExecutionSearchEvent>(
    executionSearch(createLibSwampContext(), {
      workflows: {
        findAllWorkflows: () =>
          Promise.resolve(
            ["alpha", "beta", "gamma"].map((name) => ({ id: name, name })),
          ) as never,
        runIndexOf: (id) => Promise.resolve(snapshotOf(rows, id)),
        ...(readable
          ? { isReadable: (_id, name) => Promise.resolve(readable.has(name)) }
          : {}),
      },
      directRuns: () => Promise.resolve({ runs, state: "current" }),
      resolveModelNames: (keys) => Promise.resolve(keys.map(() => undefined)),
      definitionNameById: () => Promise.resolve(undefined),
      ...(readable
        ? {
          isReadable: (group) =>
            Promise.resolve(readable.has(group.methodName)),
        }
        : {}),
    }, input),
  );
  return events[events.length - 1];
}

Deno.test("executionSearch: pages join into exactly the readable runs that match, newest first, with matching counts", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(rowArb, { maxLength: 40 }),
      fc.option(fc.subarray(["alpha", "beta", "gamma"]), { nil: undefined }),
      fc.subarray(["workflow", "behavior"]),
      fc.subarray(["succeeded", "failed", "cancelled"]),
      fc.constantFrom("", "ALPH", "bet", "nothing"),
      fc.integer({ min: 1, max: 7 }),
      fc.option(fc.integer({ min: 0, max: 40 }), { nil: undefined }),
      fc.option(fc.integer({ min: 0, max: 40 }), { nil: undefined }),
      async (raw, names, kinds, statuses, query, limit, from, to) => {
        const rows = raw.map((row, i) => ({ ...row, id: `run-${i}` }));
        const at = (n?: number) =>
          n === undefined
            ? undefined
            : new Date(EPOCH + n * HOUR / 4).toISOString();
        const counted = rows.filter((row) =>
          (names === undefined || names.includes(row.what)) &&
          (kinds.length === 0 || kinds.includes(row.kind)) &&
          (from === undefined || row.at >= from) &&
          (to === undefined || row.at < to) &&
          row.what.includes(query.toLowerCase())
        );
        const listed = counted.filter((row) =>
          statuses.length === 0 || statuses.includes(row.status)
        );
        const seen: string[] = [];
        let last = Infinity;
        for (let offset = 0;; offset += limit) {
          const event = await search(rows, {
            kinds,
            statuses,
            query,
            limit,
            offset,
            since: at(from),
            until: at(to),
            timeline: true,
          }, names && new Set(names));
          assert(event.kind === "completed", JSON.stringify(event));
          const { results, totals, timeline } = event.data;
          assertEquals(event.total, listed.length);
          const count = (status: string) =>
            counted.filter((row) => row.status === status).length;
          assertEquals(totals, {
            runs: counted.length,
            succeeded: count("succeeded"),
            failed: count("failed"),
            cancelled: count("cancelled"),
            running: 0,
            suspended: 0,
            durationMs: counted.reduce((sum, r) => sum + r.durationMs, 0),
          });
          assertEquals(
            timeline?.reduce((sum, slot) => sum + slot.runs, 0),
            counted.length,
          );
          if (results.length === 0) break;
          for (const run of results) {
            const started = Date.parse(run.startedAt!);
            assert(started <= last);
            last = started;
            seen.push(run.runId);
          }
        }
        assertEquals(seen.toSorted(), listed.map((r) => r.id).toSorted());
      },
    ),
    { numRuns: 200 },
  );
});

Deno.test("executionSearch: a workflow-only filter leaves behavior runs out", async () => {
  const row = {
    what: "alpha",
    status: "failed",
    at: 1,
    durationMs: 1,
  } as const;
  const event = await search([
    { ...row, kind: "workflow", id: "w" },
    { ...row, kind: "behavior", id: "b" },
  ], { workflows: ["alpha"] });
  assert(event.kind === "completed");
  assertEquals(event.data.results.map((r) => r.runId), ["w"]);
  assertEquals(event.data.totals.runs, 1);
});

for (
  const [label, input, message] of [
    ["an unknown status", { statuses: ["odd"] }, "Invalid status"],
    ["an unknown kind", { kinds: ["odd"] }, "Invalid kind"],
    ["a page over the cap", { limit: 101 }, "Invalid page"],
    ["a negative offset", { offset: -1 }, "Invalid page"],
    ["a malformed bound", { since: "yesterday" }, "Invalid since"],
  ] as const
) {
  Deno.test(`executionSearch: refuses ${label}`, async () => {
    const event = await search([], input);
    assert(event.kind === "error");
    assertStringIncludes(event.error.message, message);
  });
}
