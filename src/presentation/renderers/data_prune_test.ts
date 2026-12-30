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

import { configure, type LogRecord, reset } from "@logtape/logtape";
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

Deno.test("data prune: when everything was left out it says so, and lists only what no preview listed (swamp-club#6652)", async () => {
  const item = (modelId: string) => ({
    type: "test/x",
    modelId,
    dataNames: [],
    versionCount: 1,
    reason: "recorded_by_others" as const,
    recordedBy: ["user:alice"],
  });
  const printed = async (
    data: Partial<DataPruneData>,
    shown?: DataPruneData["leftOut"],
  ) => {
    const records: LogRecord[] = [];
    await configure({
      reset: true,
      sinks: { kept: (record) => records.push(record) },
      loggers: [
        { category: ["data"], sinks: ["kept"], lowestLevel: "info" },
        { category: ["logtape", "meta"], sinks: [], lowestLevel: "fatal" },
      ],
    });
    try {
      createDataPruneRenderer("log", shown).handlers().completed({
        kind: "completed",
        data: { modelsReclaimed: 0, dryRun: false, ...data } as DataPruneData,
      });
    } finally {
      await reset();
    }
    return records.map(({ message }) => message.map(String).join("")).join(
      "\n",
    );
  };
  const leftOut = [item("one")];
  const all = await printed({ leftOut });
  assertStringIncludes(
    all,
    "Nothing was reclaimed: all orphaned data is left out unless --include-others",
  );
  assertStringIncludes(all, "--include-others");
  assertEquals(all.includes("Prune complete"), false);
  assertStringIncludes(
    await printed({ leftOut, dryRun: true }),
    "would reclaim nothing",
  );
  const again = await printed({ leftOut, modelsReclaimed: 1 }, leftOut);
  assertStringIncludes(again, "Prune complete");
  assertEquals(again.includes("Left out"), false);
  assertStringIncludes(
    await printed({ leftOut: [...leftOut, item("two")] }, leftOut),
    "Left out 2",
  );
  assertStringIncludes(await printed({ leftOut: [] }), "Prune complete");
});
