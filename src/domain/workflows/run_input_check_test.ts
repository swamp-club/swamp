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

import { assert, assertEquals } from "@std/assert";
import { checkRunInputs } from "./run_input_check.ts";
import type { InputsSchema } from "../definitions/definition.ts";

const SCHEMA: InputsSchema = {
  required: ["pr"],
  properties: {
    pr: { type: "string" },
    count: { type: "integer" },
    mode: { type: "string", default: "fast" },
  },
};

Deno.test("checkRunInputs: coerces, applies defaults and accepts inputs the run would accept", () => {
  const checked = checkRunInputs({ pr: "PR-1", count: "3" }, SCHEMA);
  assert(checked.valid);
  assertEquals(checked.inputs, { pr: "PR-1", count: 3, mode: "fast" });
});

Deno.test("checkRunInputs: a missing required input or a wrong type is refused with the input named", () => {
  const missing = checkRunInputs({}, SCHEMA);
  assert(!missing.valid);
  assert(missing.errors.some((error) => error.message.includes("pr")));
  const wrong = checkRunInputs({ pr: "PR-1", count: "many" }, SCHEMA);
  assert(!wrong.valid);
  assert(wrong.errors.length > 0);
});
