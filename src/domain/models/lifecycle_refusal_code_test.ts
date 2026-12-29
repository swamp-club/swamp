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
import { UserError } from "../errors.ts";
import { LIFECYCLE_ERROR_CODES, remoteTransitionRefusal } from "./lifecycle.ts";
import { lifecycleRefusalCode } from "./lifecycle_refusal_code.ts";

const REFUSALS = [
  "wrong_state",
  "lifecycle_changed",
  "lifecycle_invalid",
  "lifecycle_transition_lost",
  "lifecycle_remote_unsupported",
  "requires_not_met",
  "requires_failed",
];

Deno.test("lifecycleRefusalCode: each method-run refusal code is returned, on the error or through its causes", () => {
  for (const code of REFUSALS) {
    assertEquals(lifecycleRefusalCode(new UserError("refused", code)), code);
    const wrapped = new Error("outer", {
      cause: new Error("middle", { cause: new UserError("refused", code) }),
    });
    assertEquals(lifecycleRefusalCode(wrapped), code);
  }
  assertEquals(
    lifecycleRefusalCode(
      remoteTransitionRefusal({ behavior: "b", method: "m" }),
    ),
    LIFECYCLE_ERROR_CODES.remoteUnsupported,
  );
});

Deno.test("lifecycleRefusalCode: any other error, code or value is not a lifecycle refusal", () => {
  for (
    const error of [
      new Error("boom"),
      new UserError("refused", "method_execution_failed"),
      new UserError("refused", LIFECYCLE_ERROR_CODES.stateUnknown),
      { code: 42 },
      "wrong_state",
      undefined,
      null,
    ]
  ) {
    assertEquals(lifecycleRefusalCode(error), undefined, String(error));
  }
});

Deno.test("lifecycleRefusalCode: a cause cycle ends the walk", () => {
  const a = new Error("a") as Error & { cause?: unknown };
  const b = new Error("b", { cause: a });
  a.cause = b;
  assertEquals(lifecycleRefusalCode(a), undefined);
});
