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
import {
  GUIDANCE_BODY_MAX_BYTES,
  GUIDANCE_DESCRIPTION_MAX_LENGTH,
  WorkflowGuidanceSchema,
} from "./workflow_guidance.ts";

function refusal(input: unknown): string {
  const result = WorkflowGuidanceSchema.safeParse(input);
  assert(!result.success, "expected a refusal");
  return result.error.issues.map((issue) => issue.message).join("\n");
}

Deno.test("WorkflowGuidanceSchema: accepts a one-line description and a markdown body", () => {
  const guidance = {
    description: "Use when a member asks to roll back a release.",
    body: "# Rollback\n\nConfirm the service with the member first.\n",
  };
  assertEquals(WorkflowGuidanceSchema.parse(guidance), guidance);
});

Deno.test("WorkflowGuidanceSchema: requires a description and a body", () => {
  assert(!WorkflowGuidanceSchema.safeParse({ body: "text" }).success);
  assert(!WorkflowGuidanceSchema.safeParse({ description: "when" }).success);
  assertStringIncludes(
    refusal({ description: "  ", body: "text" }),
    "guidance.description must not be empty",
  );
  assertStringIncludes(
    refusal({ description: "when", body: "\n\t " }),
    "guidance.body must not be empty",
  );
});

Deno.test("WorkflowGuidanceSchema: refuses a description over the limit", () => {
  const atLimit = "a".repeat(GUIDANCE_DESCRIPTION_MAX_LENGTH);
  assert(
    WorkflowGuidanceSchema.safeParse({ description: atLimit, body: "b" })
      .success,
  );
  assertStringIncludes(
    refusal({ description: `${atLimit}a`, body: "b" }),
    `at most ${GUIDANCE_DESCRIPTION_MAX_LENGTH} characters`,
  );
});

Deno.test("WorkflowGuidanceSchema: refuses line breaks and control characters in the description", () => {
  for (
    const description of ["first\nsecond", "tab\there", "bell\x07", "\x9b"]
  ) {
    assertStringIncludes(
      refusal({ description, body: "b" }),
      "must be one line",
    );
  }
});

Deno.test("WorkflowGuidanceSchema: caps the body in UTF-8 bytes, not characters", () => {
  const atCap = "a".repeat(GUIDANCE_BODY_MAX_BYTES);
  assert(
    WorkflowGuidanceSchema.safeParse({ description: "d", body: atCap }).success,
  );
  assertStringIncludes(
    refusal({ description: "d", body: `${atCap}a` }),
    "guidance.body must be at most 32 KiB",
  );
  // three bytes each: under the cap in characters, over it in bytes
  const multibyte = "€".repeat(GUIDANCE_BODY_MAX_BYTES / 3 + 1);
  assert(multibyte.length < GUIDANCE_BODY_MAX_BYTES);
  assertStringIncludes(
    refusal({ description: "d", body: multibyte }),
    "guidance.body must be at most 32 KiB",
  );
});

Deno.test("WorkflowGuidanceSchema: refuses keys it does not know", () => {
  assert(
    !WorkflowGuidanceSchema.safeParse({
      description: "d",
      body: "b",
      name: "x",
    }).success,
  );
});
