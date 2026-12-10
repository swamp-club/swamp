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

import { assertEquals, assertThrows } from "@std/assert";
import { UserError } from "../../domain/errors.ts";
import {
  parseTimeoutFlag,
  publishesRecordedVersions,
  pushConfirmed,
  recordedVersionsPendingRefusal,
  recordedVersionsRefusal,
} from "./datastore_sync.ts";

Deno.test("parseTimeoutFlag: converts positive integer seconds to milliseconds", () => {
  assertEquals(parseTimeoutFlag(1), 1_000);
  assertEquals(parseTimeoutFlag(60), 60_000);
  assertEquals(parseTimeoutFlag(1800), 1_800_000);
});

Deno.test("parseTimeoutFlag: accepts the upper-bound value (21600s = 6h)", () => {
  assertEquals(parseTimeoutFlag(21_600), 21_600_000);
});

Deno.test("parseTimeoutFlag: rejects zero with a UserError", () => {
  assertThrows(
    () => parseTimeoutFlag(0),
    UserError,
    "--timeout must be greater than 0",
  );
});

Deno.test("parseTimeoutFlag: rejects negative values with a UserError", () => {
  assertThrows(
    () => parseTimeoutFlag(-1),
    UserError,
    "--timeout must be greater than 0",
  );
  assertThrows(
    () => parseTimeoutFlag(-3600),
    UserError,
    "--timeout must be greater than 0",
  );
});

Deno.test("parseTimeoutFlag: rejects values above the 21600s cap", () => {
  assertThrows(
    () => parseTimeoutFlag(21_601),
    UserError,
    "--timeout must be at most 21600 seconds",
  );
  assertThrows(
    () => parseTimeoutFlag(99_999),
    UserError,
    "SWAMP_DATASTORE_SYNC_TIMEOUT_MS",
  );
});

Deno.test("parseTimeoutFlag: rejects non-integer numbers", () => {
  assertThrows(
    () => parseTimeoutFlag(1.5),
    UserError,
    "--timeout must be a positive integer",
  );
  assertThrows(
    () => parseTimeoutFlag(Number.NaN),
    UserError,
    "--timeout must be a positive integer",
  );
  assertThrows(
    () => parseTimeoutFlag(Number.POSITIVE_INFINITY),
    UserError,
    "--timeout must be a positive integer",
  );
});

Deno.test("parseTimeoutFlag: rejects non-number inputs defensively", () => {
  // Cliffy's `:integer` parser should deliver a number, but a future loosening
  // must still surface a clean UserError, not a runtime type error
  assertThrows(
    () => parseTimeoutFlag("60"),
    UserError,
    "--timeout must be a positive integer",
  );
  assertThrows(
    () => parseTimeoutFlag(null),
    UserError,
    "--timeout must be a positive integer",
  );
  assertThrows(
    () => parseTimeoutFlag(undefined),
    UserError,
    "--timeout must be a positive integer",
  );
});

Deno.test("publishesRecordedVersions: a sync, a confirmed push, or a script's push, never an interactive preview", () => {
  for (const interactive of [true, false]) {
    assertEquals(publishesRecordedVersions("sync", false, interactive), true);
    assertEquals(publishesRecordedVersions("push", true, interactive), true);
    assertEquals(publishesRecordedVersions("pull", true, interactive), false);
    assertEquals(
      publishesRecordedVersions("hydrate", true, interactive),
      false,
    );
  }
  assertEquals(publishesRecordedVersions("push", false, true), false);
  // a script recovering from a crashed run runs a plain --push: it publishes
  // under the behavior locks instead of being refused
  assertEquals(publishesRecordedVersions("push", false, false), true);
});

Deno.test("pushConfirmed: a script's push that published what earlier runs left completes, so it reports what it wrote", () => {
  const none = { published: 0, dropped: 0 };
  assertEquals(pushConfirmed(true, true, undefined), true);
  assertEquals(pushConfirmed(true, false, none), true);
  // an interactive push without --yes stays a preview
  assertEquals(pushConfirmed(false, true, { published: 2, dropped: 0 }), false);
  // a script's push with nothing left by earlier runs stays a preview
  assertEquals(pushConfirmed(false, false, undefined), false);
  assertEquals(pushConfirmed(false, false, none), false);
  // a script's push that published, dropped or settled an earlier run's data
  // completes, so its output is not a preview claiming nothing was uploaded
  assertEquals(pushConfirmed(false, false, { published: 3, dropped: 0 }), true);
  assertEquals(pushConfirmed(false, false, { published: 0, dropped: 1 }), true);
  assertEquals(
    pushConfirmed(false, false, { published: 0, dropped: 0, runsSettled: 1 }),
    true,
  );
});

Deno.test("recordedVersionsPendingRefusal: a push without --yes refuses while versions are recorded", () => {
  assertEquals(
    recordedVersionsPendingRefusal({ recordedVersions: 0, abandonedRuns: 0 }),
    undefined,
  );
  const refusal = recordedVersionsPendingRefusal({
    recordedVersions: 3,
    abandonedRuns: 1,
  });
  assertEquals(refusal?.code, "datastore_recorded_versions_pending");
  assertEquals(
    refusal?.message.includes("swamp datastore sync --push --yes"),
    true,
  );
  assertEquals(refusal?.message.includes("1 interrupted run(s)"), true);
});

Deno.test("recordedVersionsRefusal: an interrupted run left unpublished refuses too", () => {
  const refusal = recordedVersionsRefusal({
    published: 0,
    dropped: 0,
    left: 0,
    runsLeft: 1,
    leftBehaviors: ["t/m"],
  });
  assertEquals(refusal?.code, "datastore_recorded_versions_unpublished");
  assertEquals(refusal?.message.includes("1 interrupted run(s)"), true);
});

Deno.test("recordedVersionsRefusal: refuses while recorded versions are left, naming the count, behaviors, what was settled and the code", () => {
  assertEquals(
    recordedVersionsRefusal({ published: 0, dropped: 0, left: 0 }),
    undefined,
  );
  const refusal = recordedVersionsRefusal({
    published: 1,
    dropped: 1,
    left: 2,
    leftBehaviors: ["t/m"],
  });
  assertEquals(refusal instanceof UserError, true);
  assertEquals(refusal?.code, "datastore_recorded_versions_unpublished");
  assertEquals(refusal?.message.startsWith("2 data version(s)"), true);
  assertEquals(refusal?.message.includes("(t/m)"), true);
  assertEquals(
    refusal?.message.includes("1 were published and 1 dropped"),
    true,
  );
});
