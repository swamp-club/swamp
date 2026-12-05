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
import { RetentionPolicy } from "./retention_policy.ts";
import {
  effectiveRunRetention,
  RunRetentionOverrides,
  shortensRunRetention,
} from "./run_retention.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

Deno.test("effectiveRunRetention: a workflow override wins over the repo value", () => {
  const policy = RetentionPolicy.fromConfig({
    automatic: true,
    workflowRuns: "30d",
  });
  assertEquals(effectiveRunRetention(policy, "14d"), {
    duration: "14d",
    ms: 14 * DAY_MS,
    source: "workflow",
    enforced: true,
  });
});

Deno.test("effectiveRunRetention: inherits workflowRuns, then the shared retention", () => {
  assertEquals(
    effectiveRunRetention(
      RetentionPolicy.fromConfig({ workflowRuns: "30d" }),
      undefined,
    ),
    { duration: "30d", ms: 30 * DAY_MS, source: "repo", enforced: false },
  );
  assertEquals(
    effectiveRunRetention(
      RetentionPolicy.fromConfig({ automatic: true, retention: "2w" }),
      undefined,
    ),
    { duration: "2w", ms: 14 * DAY_MS, source: "repo", enforced: true },
  );
});

Deno.test("effectiveRunRetention: falls back to the run gc default, never enforced", () => {
  assertEquals(
    effectiveRunRetention(
      RetentionPolicy.fromConfig({ automatic: true }),
      undefined,
    ),
    { duration: "30d", ms: 30 * DAY_MS, source: "default", enforced: false },
  );
});

Deno.test("effectiveRunRetention: an unparseable override is ignored", () => {
  const result = effectiveRunRetention(
    RetentionPolicy.fromConfig({ workflowRuns: "30d" }),
    "soon",
  );
  assertEquals(result.source, "repo");
});

Deno.test("shortensRunRetention: compares against the current override, else the repo value", () => {
  const policy = RetentionPolicy.fromConfig({ workflowRuns: "30d" });
  assertEquals(shortensRunRetention(policy, undefined, "14d"), true);
  assertEquals(shortensRunRetention(policy, undefined, "60d"), false);
  assertEquals(shortensRunRetention(policy, "60d", "45d"), true);
  assertEquals(shortensRunRetention(policy, "7d", "14d"), false);
  assertEquals(shortensRunRetention(policy, "14d", "14d"), false);
  assertEquals(shortensRunRetention(policy, "14d", undefined), false);
});

Deno.test("shortensRunRetention: removing an override longer than the repo value shortens it", () => {
  const policy = RetentionPolicy.fromConfig({ workflowRuns: "30d" });
  assertEquals(shortensRunRetention(policy, "60d", undefined), true);
  assertEquals(shortensRunRetention(policy, "60d", "not-a-duration"), true);
  assertEquals(shortensRunRetention(policy, undefined, undefined), false);
});

Deno.test("shortensRunRetention: removing an override shorter than the run gc default never shortens", () => {
  const policy = RetentionPolicy.fromConfig({ automatic: true });
  assertEquals(shortensRunRetention(policy, "14d", undefined), false);
});

Deno.test("shortensRunRetention: with no repo run retention it compares against the run gc default", () => {
  const policy = RetentionPolicy.fromConfig({ automatic: true });
  assertEquals(shortensRunRetention(policy, undefined, "7d"), true);
  assertEquals(shortensRunRetention(policy, undefined, "1000y"), false);
  assertEquals(shortensRunRetention(policy, "60d", undefined), true);
});

Deno.test("RunRetentionOverrides: the longest wins for a shared ID, case-insensitively", () => {
  const overrides = RunRetentionOverrides.from([
    { workflowId: "AAA", garbageCollection: "7d" },
    { workflowId: "aaa", garbageCollection: "14d" },
    { workflowId: "bbb", garbageCollection: "nonsense" },
  ]);
  assertEquals(overrides.retentionMs("aaa"), 14 * DAY_MS);
  assertEquals(overrides.retentionMs("bbb"), undefined);
  assertEquals(overrides.workflowIds(), ["aaa"]);
});

Deno.test("RunRetentionOverrides.cutoffFor: own retention, else the fallback, else none", () => {
  const overrides = RunRetentionOverrides.from([
    { workflowId: "aaa", garbageCollection: "1d" },
  ]);
  const now = 100 * DAY_MS;
  assertEquals(
    overrides.cutoffFor("aaa", now, 30 * DAY_MS)?.getTime(),
    99 * DAY_MS,
  );
  assertEquals(
    overrides.cutoffFor("ccc", now, 30 * DAY_MS)?.getTime(),
    70 * DAY_MS,
  );
  assertEquals(overrides.cutoffFor("ccc", now, undefined), undefined);
});

Deno.test("RunRetentionOverrides.cutoffFor: a copy sharing the ID with no value of its own inherits, and the longer applies", () => {
  const now = 100 * DAY_MS;
  const overrides = RunRetentionOverrides.from(
    [{ workflowId: "aaa", garbageCollection: "7d" }],
    { inheritingIds: ["AAA", "zzz"] },
  );
  assertEquals(
    overrides.cutoffFor("aaa", now, 30 * DAY_MS)?.getTime(),
    70 * DAY_MS,
  );
  assertEquals(
    overrides.cutoffFor("aaa", now, 3 * DAY_MS)?.getTime(),
    93 * DAY_MS,
  );
  assertEquals(overrides.cutoffFor("aaa", now, undefined), undefined);
  assertEquals(
    overrides.cutoffFor("zzz", now, 30 * DAY_MS)?.getTime(),
    70 * DAY_MS,
  );
});
