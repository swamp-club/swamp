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

import { assertEquals, assertStringIncludes } from "@std/assert";
import type { DataPruneData } from "../../libswamp/data/prune.ts";
import { createDataPruneRenderer, prunedByOlderServe } from "./data_prune.ts";

Deno.test("data prune: a serve that does not say what it left out is warned about when it pruned something (swamp-club#6615)", () => {
  assertStringIncludes(
    prunedByOlderServe({ modelsReclaimed: 2, dryRun: false }) ?? "",
    "may have included data others recorded",
  );
  assertStringIncludes(
    prunedByOlderServe({ modelsReclaimed: 2, dryRun: true }) ?? "",
    "would include data others recorded",
  );
  assertEquals(prunedByOlderServe({ modelsReclaimed: 0 }), undefined);
  assertEquals(
    prunedByOlderServe({ modelsReclaimed: 2, leftOut: [] }),
    undefined,
  );
});

Deno.test("data prune JSON: what was left out is absent, not empty, when an older serve did not say (swamp-club#6615)", () => {
  const printed = (leftOut?: DataPruneData["leftOut"]) => {
    const lines: string[] = [];
    const original = console.log;
    console.log = (line: string) => lines.push(line);
    try {
      createDataPruneRenderer("json").handlers().completed({
        kind: "completed",
        data: { modelsReclaimed: 1, dryRun: true, leftOut } as DataPruneData,
      });
    } finally {
      console.log = original;
    }
    return JSON.parse(lines.join("\n"));
  };
  assertEquals("leftOut" in printed(), false);
  assertEquals(printed([]).leftOut, []);
});
