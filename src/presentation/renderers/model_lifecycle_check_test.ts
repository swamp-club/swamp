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
  ModelLifecycleCheckData,
  ModelLifecycleCheckEvent,
} from "../../libswamp/models/lifecycle_check.ts";
import { UserError } from "../../domain/errors.ts";
import { createModelLifecycleCheckRenderer } from "./model_lifecycle_check.ts";

const BASE = {
  modelId: "id-1",
  modelName: "my-change",
  modelType: "@acme/change",
  method: "approve",
  state: "in_review",
};

const REFUSED: ModelLifecycleCheckData = {
  ...BASE,
  allowed: false,
  code: "requires_not_met",
  message: "The review still has blocking findings.",
  condition: {
    when: "${{ self.data.review.attributes.blocking == 0 }}",
    result: "not_met",
  },
};

const ALLOWED: ModelLifecycleCheckData = {
  ...BASE,
  allowed: true,
  to: "approved",
  condition: { when: REFUSED.condition!.when, result: "met" },
};

function rendered(mode: "log" | "json", data: ModelLifecycleCheckData): string {
  const logs: string[] = [];
  const original = console.log;
  console.log = (msg: string) => logs.push(msg);
  try {
    createModelLifecycleCheckRenderer(mode).handlers().completed({
      kind: "completed",
      data,
    });
  } finally {
    console.log = original;
  }
  return stripAnsiCode(logs.join("\n"));
}

Deno.test("ModelLifecycleCheckRenderer: log mode names the condition, its result and the refusal", () => {
  const out = rendered("log", REFUSED);
  assertStringIncludes(
    out,
    "Lifecycle check: approve on my-change (@acme/change)",
  );
  assertStringIncludes(out, "State: in_review");
  assertStringIncludes(
    out,
    "Condition: ${{ self.data.review.attributes.blocking == 0 }} false",
  );
  assertStringIncludes(
    out,
    "Would be refused: The review still has blocking findings. (requires_not_met)",
  );
  assertStringIncludes(out, "the gate decides again when the method runs");
});

Deno.test("ModelLifecycleCheckRenderer: log mode says where an allowed run would go", () => {
  const out = rendered("log", ALLOWED);
  assertStringIncludes(out, "Would run: \u2192 approved");
  assertStringIncludes(out, " true");
});

Deno.test("ModelLifecycleCheckRenderer: json mode prints the data", () => {
  assertEquals(JSON.parse(rendered("json", REFUSED)), REFUSED);
  assertEquals(JSON.parse(rendered("json", ALLOWED)), ALLOWED);
});

Deno.test("ModelLifecycleCheckRenderer: an error keeps its code", () => {
  const handlers = createModelLifecycleCheckRenderer("json").handlers();
  const error = assertThrows(
    () =>
      handlers.error({
        kind: "error",
        error: { code: "method_not_found", message: "no such method" },
      } as Extract<ModelLifecycleCheckEvent, { kind: "error" }>),
    UserError,
  );
  assertEquals((error as UserError).code, "method_not_found");
});
