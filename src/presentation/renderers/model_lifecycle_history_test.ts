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
import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { stripAnsiCode } from "@std/fmt/colors";
import type { ModelLifecycleHistoryData } from "../../libswamp/models/lifecycle_history.ts";
import { UserError } from "../../domain/errors.ts";
import { createModelLifecycleHistoryRenderer } from "./model_lifecycle_history.ts";

const DATA: ModelLifecycleHistoryData = {
  modelId: "id-1",
  modelName: "my-change",
  modelType: "@acme/change",
  records: [
    {
      version: 3,
      state: "draft",
      previousState: "approved",
      method: null,
      setByHand: true,
      transitionedAt: "2026-12-17T02:00:00.000Z",
    },
    { version: 2, unreadable: true },
    {
      version: 1,
      state: "needs_attention",
      previousState: "failed",
      method: "retry",
      setByHand: false,
      transitionedAt: "2026-12-17T01:00:00.000Z",
      runId: "run-1",
      limited: true,
      chain: { id: "c1", depth: 2 },
    },
  ],
  nextBefore: 1,
};

function rendered(mode: "log" | "json", data = DATA): string {
  const logs: string[] = [];
  const original = console.log;
  console.log = (msg: string) => logs.push(msg);
  try {
    createModelLifecycleHistoryRenderer(mode).handlers().completed({
      kind: "completed",
      data,
    });
  } finally {
    console.log = original;
  }
  return stripAnsiCode(logs.join("\n"));
}

Deno.test("ModelLifecycleHistoryRenderer: log mode lists each version newest first, with how it moved and the next page", () => {
  const out = rendered("log");
  assertStringIncludes(out, "Lifecycle history: my-change (@acme/change)");
  assertStringIncludes(
    out,
    "v3 2026-12-17T02:00:00.000Z approved → draft set by hand",
  );
  assertStringIncludes(out, "v2 this version could not be read");
  assertStringIncludes(
    out,
    "v1 2026-12-17T01:00:00.000Z failed → needs_attention by retry (limit reached; trigger chain c1 depth 2)",
  );
  assertStringIncludes(out, "Older transitions: --before 1");
  assertEquals(out.indexOf("v3") < out.indexOf("v1"), true);
});

Deno.test("ModelLifecycleHistoryRenderer: log mode says when nothing is recorded", () => {
  const out = rendered("log", { ...DATA, records: [], nextBefore: undefined });
  assertStringIncludes(out, "No transitions recorded.");
  assertEquals(out.includes("--before"), false);
});

Deno.test("ModelLifecycleHistoryRenderer: json mode prints the data, and an error is a UserError", () => {
  assertEquals(JSON.parse(rendered("json")), DATA);
  assertThrows(
    () =>
      createModelLifecycleHistoryRenderer("log").handlers().error({
        kind: "error",
        error: { code: "lifecycle_absent", message: "no lifecycle" },
      }),
    UserError,
    "no lifecycle",
  );
});
