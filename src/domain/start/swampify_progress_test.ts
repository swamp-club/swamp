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
  lastRunsByBehavior,
  METHOD_SUMMARY_DATA_NAME,
  summariseSwampifyProgress,
} from "./swampify_progress.ts";

function summary(modelName: string, at: string, status = "succeeded") {
  return {
    name: METHOD_SUMMARY_DATA_NAME,
    modelName,
    tags: {},
    createdAt: at,
    content: { methodName: "run", status },
  };
}

Deno.test("lastRunsByBehavior: keeps each behavior's newest run", () => {
  const runs = lastRunsByBehavior([
    summary("a", "2026-12-20T10:00:00.000Z"),
    summary("a", "2026-12-20T12:00:00.000Z", "failed"),
    summary("b", "2026-12-19T09:00:00.000Z"),
  ]);
  assertEquals(runs.get("a"), {
    method: "run",
    status: "failed",
    at: "2026-12-20T12:00:00.000Z",
  });
  assertEquals(runs.get("b")?.at, "2026-12-19T09:00:00.000Z");
});

Deno.test("lastRunsByBehavior: passes over rows it cannot read", () => {
  const runs = lastRunsByBehavior([
    { name: "other", modelName: "a", tags: {}, content: {} },
    { ...summary("b", "2026-12-20T10:00:00.000Z"), content: "text" },
    { ...summary("c", "2026-12-20T10:00:00.000Z"), createdAt: 5 },
  ]);
  assertEquals(runs.size, 0);
});

Deno.test("summariseSwampifyProgress: no swampify items is no progress", () => {
  assertEquals(summariseSwampifyProgress([]), null);
  assertEquals(
    summariseSwampifyProgress([summary("a", "2026-12-20T10:00:00.000Z")]),
    null,
  );
});

Deno.test("summariseSwampifyProgress: an unreadable offer is left out, not thrown", () => {
  const progress = summariseSwampifyProgress([{
    name: "swampify-offer",
    modelName: "swampify",
    tags: { type: "swampify-offer", updatedAt: "2026-12-20T10:00:00.000Z" },
    content: { schemaVersion: 1 },
  }]);
  assertEquals(progress, { assessed: null, offer: null, comparisons: [] });
});
