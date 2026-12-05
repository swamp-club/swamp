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
import fc from "fast-check";
import { RetentionPolicy } from "./retention_policy.ts";
import {
  effectiveRunRetention,
  RunRetentionOverrides,
} from "./run_retention.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const days = fc.integer({ min: 1, max: 3650 });

Deno.test("effectiveRunRetention: a valid override always wins and is the value applied", () => {
  fc.assert(
    fc.property(days, fc.option(days, { nil: undefined }), (own, repo) => {
      const policy = RetentionPolicy.fromConfig(
        repo === undefined ? { automatic: true } : {
          automatic: true,
          workflowRuns: `${repo}d`,
        },
      );
      const result = effectiveRunRetention(policy, `${own}d`);
      assertEquals(result.source, "workflow");
      assertEquals(result.ms, own * DAY_MS);
    }),
  );
});

Deno.test("RunRetentionOverrides: a shared ID keeps the longest of its overrides, in any order", () => {
  fc.assert(
    fc.property(fc.array(days, { minLength: 1, maxLength: 8 }), (values) => {
      const overrides = RunRetentionOverrides.from(
        values.map((value) => ({
          workflowId: "same-id",
          garbageCollection: `${value}d`,
        })),
      );
      assertEquals(
        overrides.retentionMs("same-id"),
        Math.max(...values) * DAY_MS,
      );
    }),
  );
});

Deno.test("RunRetentionOverrides.cutoffFor: an overridden ID uses its own retention whatever the fallback", () => {
  fc.assert(
    fc.property(days, days, (own, fallback) => {
      const overrides = RunRetentionOverrides.from([
        { workflowId: "w", garbageCollection: `${own}d` },
      ]);
      const now = 10_000 * DAY_MS;
      const cutoff = overrides.cutoffFor("w", now, fallback * DAY_MS);
      assert(cutoff !== undefined);
      assertEquals(cutoff.getTime(), now - own * DAY_MS);
    }),
  );
});
