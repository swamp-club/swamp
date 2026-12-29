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
  behaviorRunsPending,
  endedRuns,
  executionPayload,
  liveBehaviorRuns,
  unrecordedRuns,
} from "./executions.ts";

const live = (runId: string, resourceName = "deploy", methodName = "run") => ({
  runId,
  kind: "method-run",
  resourceName,
  methodName,
  durationMs: 1,
});

Deno.test("executionPayload: asks for one page and leaves unset filters out", () => {
  assertEquals(
    executionPayload({
      kinds: ["workflow", "behavior"],
      limit: 25,
      offset: 50,
      query: "  ",
      statuses: [],
      sources: [],
      workflows: null,
    }),
    { kinds: ["workflow", "behavior"], limit: 25, offset: 50 },
  );
  assertEquals(
    executionPayload({
      kinds: ["workflow"],
      limit: 0,
      query: " db ",
      statuses: ["failed"],
      sources: ["api"],
      workflows: ["a"],
      since: "7d",
      timeline: true,
    }),
    {
      kinds: ["workflow"],
      limit: 0,
      query: "db",
      statuses: ["failed"],
      triggerSources: ["api"],
      workflows: ["a"],
      since: "7d",
      timeline: true,
    },
  );
});

Deno.test("behaviorRunsPending: tells an answer missing behavior runs from a full one", () => {
  assertEquals(behaviorRunsPending({ behaviorRuns: "loading" }), "loading");
  assertEquals(behaviorRunsPending({ data: {} }), null);
  assertEquals(behaviorRunsPending(null), null);
});

Deno.test("liveBehaviorRuns: leaves workflow runs out", () => {
  const run = live("a");
  assertEquals(liveBehaviorRuns([run, { ...run, kind: "workflow" }]), [run]);
  assertEquals(liveBehaviorRuns(undefined), []);
});

Deno.test("unrecordedRuns: drops a run serve already lists, and follows the search text", () => {
  const runs = [live("a"), live("b", "Backup"), live("c", "db", "backfill")];
  assertEquals(unrecordedRuns(runs, [{ runId: "a" }], "BACK"), [
    runs[1],
    runs[2],
  ]);
});

Deno.test("endedRuns: names the runs that are no longer live", () => {
  assertEquals(endedRuns([live("a"), live("b")], [{ runId: "b" }]), [
    live("a"),
  ]);
});
