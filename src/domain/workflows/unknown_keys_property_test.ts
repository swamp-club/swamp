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
import fc from "fast-check";
import { ignoredStepTaskKeys } from "./unknown_keys.ts";
import { STEP_TASK_KEYS } from "./step_task.ts";

const arbTaskType = fc.constantFrom(...Object.keys(STEP_TASK_KEYS));

Deno.test("property: ignoredStepTaskKeys reports exactly the keys outside the task type's own", () => {
  fc.assert(
    fc.property(
      arbTaskType,
      fc.uniqueArray(fc.string({ minLength: 1, maxLength: 12 }), {
        maxLength: 5,
      }),
      fc.subarray([...STEP_TASK_KEYS.model_method, ...STEP_TASK_KEYS.workflow]),
      (type, extras, borrowed) => {
        const known = STEP_TASK_KEYS[type];
        const task: Record<string, unknown> = { type };
        for (const key of [...borrowed, ...extras]) {
          if (key !== "type") task[key] = 1;
        }
        const expected = Object.keys(task).filter((key) =>
          !known.includes(key)
        );
        const found = ignoredStepTaskKeys({
          jobs: [{ name: "j", steps: [{ name: "s", task }] }],
        });
        assertEquals(found.map((f) => f.key), expected);
        for (const f of found) {
          assertEquals(f.path, `jobs[0].steps[0].task.${f.key}`);
        }
      },
    ),
    { numRuns: 300 },
  );
});
