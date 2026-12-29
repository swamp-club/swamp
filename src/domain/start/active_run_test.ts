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
import { activeRunsFrom } from "./active_run.ts";

const NOW = Date.parse("2026-12-22T10:00:00.000Z");

Deno.test("activeRunsFrom: keeps running, live rows, newest first, timed on this clock", () => {
  assertEquals(
    activeRunsFrom({
      runs: [
        {
          runKind: "model_method",
          modelType: "@swamp/agent-sessions",
          methodName: "import",
          workflowName: null,
          status: "running",
          stale: false,
          startedAt: "2026-12-22T09:59:00.000Z",
        },
        {
          runKind: "workflow",
          modelType: null,
          methodName: null,
          workflowName: "@swamp/agent-sessions/swampify-understand",
          status: "running",
          stale: false,
          startedAt: "2026-12-22T09:59:50.000Z",
        },
      ],
    }, NOW),
    [
      {
        runKind: "workflow",
        modelType: null,
        methodName: null,
        workflowName: "@swamp/agent-sessions/swampify-understand",
        elapsedMs: 10_000,
      },
      {
        runKind: "model_method",
        modelType: "@swamp/agent-sessions",
        methodName: "import",
        workflowName: null,
        elapsedMs: 60_000,
      },
    ],
  );
});

Deno.test("activeRunsFrom: drops finished, stale and unreadable rows", () => {
  const base = {
    runKind: "model_method",
    modelType: "t",
    methodName: "m",
    workflowName: null,
    status: "running",
    stale: false,
    startedAt: "2026-12-22T09:59:00.000Z",
  };
  assertEquals(
    activeRunsFrom({
      runs: [
        { ...base, status: "completed" },
        { ...base, stale: true },
        { ...base, startedAt: "not a date" },
        { ...base, runKind: "other" },
        "not a row",
      ],
    }, NOW),
    [],
  );
  assertEquals(activeRunsFrom(null, NOW), []);
  assertEquals(activeRunsFrom({ runs: "no" }, NOW), []);
});
