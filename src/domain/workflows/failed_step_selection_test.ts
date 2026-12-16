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
import { selectFailedStep } from "./failed_step_selection.ts";

interface Step {
  name: string;
  status: string;
  allowedFailure?: boolean;
  settledByAbort?: boolean;
  detachedNestedRun?: boolean;
}

function chosen(steps: Step[]): string | undefined {
  return selectFailedStep(steps)?.name;
}

Deno.test("selectFailedStep: names the first failed step", () => {
  assertEquals(
    chosen([
      { name: "a", status: "succeeded" },
      { name: "b", status: "failed" },
      { name: "c", status: "failed" },
    ]),
    "b",
  );
});

Deno.test("selectFailedStep: skips allowed failures and detached nested runs", () => {
  assertEquals(
    chosen([
      { name: "allowed", status: "failed", allowedFailure: true },
      { name: "detached", status: "failed", detachedNestedRun: true },
      { name: "real", status: "failed" },
    ]),
    "real",
  );
});

Deno.test("selectFailedStep: prefers a step that failed over one the abort settled", () => {
  assertEquals(
    chosen([
      { name: "settled", status: "failed", settledByAbort: true },
      { name: "real", status: "failed" },
    ]),
    "real",
  );
});

Deno.test("selectFailedStep: falls back to the first settled step when none failed of its own", () => {
  assertEquals(
    chosen([
      { name: "first", status: "failed", settledByAbort: true },
      { name: "second", status: "failed", settledByAbort: true },
    ]),
    "first",
  );
});

Deno.test("selectFailedStep: names nothing when no step failed", () => {
  assertEquals(
    chosen([
      { name: "a", status: "succeeded" },
      { name: "b", status: "skipped" },
      { name: "c", status: "failed", allowedFailure: true },
    ]),
    undefined,
  );
  assertEquals(chosen([]), undefined);
});
