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
import type {
  ModelLifecycleSetData,
  ModelLifecycleSetEvent,
} from "../../libswamp/models/lifecycle_set.ts";
import { UserError } from "../../domain/errors.ts";
import { createModelLifecycleSetRenderer } from "./model_lifecycle_set.ts";

const DATA: ModelLifecycleSetData = {
  modelId: "id-1",
  modelName: "my-change",
  modelType: "@acme/change",
  state: "in_review",
  previousState: "draft",
  settledRunId: "run-9",
};

function rendered(mode: "log" | "json"): string {
  const logs: string[] = [];
  const original = console.log;
  console.log = (msg: string) => logs.push(msg);
  try {
    const handlers = createModelLifecycleSetRenderer(mode).handlers();
    handlers.completed({ kind: "completed", data: DATA });
  } finally {
    console.log = original;
  }
  return stripAnsiCode(logs.join("\n"));
}

Deno.test("ModelLifecycleSetRenderer: log mode names the move and the cleared run", () => {
  const out = rendered("log");
  assertStringIncludes(out, "Lifecycle set: my-change (@acme/change)");
  assertStringIncludes(out, "State: draft → in_review");
  assertStringIncludes(out, "Cleared: the lost transition of run run-9");
});

Deno.test("ModelLifecycleSetRenderer: json mode prints the data", () => {
  assertEquals(JSON.parse(rendered("json")), DATA);
});

Deno.test("ModelLifecycleSetRenderer: an error keeps its code", () => {
  const handlers = createModelLifecycleSetRenderer("log").handlers();
  const error = assertThrows(
    () =>
      handlers.error({
        kind: "error",
        error: { code: "lifecycle_state_unknown", message: "no such state" },
      } as Extract<ModelLifecycleSetEvent, { kind: "error" }>),
    UserError,
  );
  assertEquals((error as UserError).code, "lifecycle_state_unknown");
});
