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
import { UserError } from "../errors.ts";
import {
  checkSwampSupports,
  decideMinSwampVersion,
  isValidMinimumSwampVersion,
  requiredSwampVersion,
  stampFieldReleases,
  SWAMP_TOO_OLD_CODE,
} from "./minimum_swamp_version.ts";
import { THIS_RELEASE } from "../models/lifecycle_field_releases.ts";

const MINIMUM = "20261211.120000.0";

function check(running: string, minimum: string | null = MINIMUM) {
  checkSwampSupports({
    extensionName: "@acme/ext",
    extensionVersion: "2026.12.11.1",
    minSwampVersion: minimum ?? undefined,
    runningSwampVersion: running,
  });
}

Deno.test("checkSwampSupports: a release below the minimum is refused with swamp_too_old naming both versions", () => {
  const running = "20261210.090000.0-sha.abc12345";
  const error = assertThrows(() => check(running), UserError);
  assertEquals(error.code, SWAMP_TOO_OLD_CODE);
  assertStringIncludes(error.message, "@acme/ext@2026.12.11.1");
  assertStringIncludes(error.message, MINIMUM);
  assertStringIncludes(error.message, running);
});

Deno.test("checkSwampSupports: a release one patch below the minimum is refused", () => {
  assertThrows(
    () => check("20261211.120000.0-sha.abc12345", "20261211.120000.1"),
    UserError,
  );
});

Deno.test("checkSwampSupports: a release at or above the minimum is accepted", () => {
  check("20261211.120000.0-sha.abc12345");
  check("20261211.120001.0-sha.abc12345");
  check("20270101.000000.0-sha.abc12345");
});

Deno.test("checkSwampSupports: a dev build is never refused", () => {
  check("20260206.200442.0-sha.");
  check("20260206.200442.0");
});

Deno.test("checkSwampSupports: no minimum accepts any build", () => {
  check("20200101.000000.0-sha.abc12345", null);
});

Deno.test("isValidMinimumSwampVersion: accepts only YYYYMMDD.HHMMSS.PATCH", () => {
  assertEquals(isValidMinimumSwampVersion("20261211.120000.0"), true);
  assertEquals(isValidMinimumSwampVersion("20261211.120000.12"), true);
  for (
    const bad of [
      "",
      "20261211.120000.0-sha.abc12345",
      "2026.12.11.1",
      "20261211.1200.0",
      "20261211.120000",
      " 20261211.120000.0",
      "v20261211.120000.0",
    ]
  ) {
    assertEquals(isValidMinimumSwampVersion(bad), false, bad);
  }
});

const RELEASES = {
  "transition.limit": "20261220.000000.0",
  "transition.requires": "20270110.000000.0",
  "trigger.signal": "20270201.000000.0",
};

Deno.test("requiredSwampVersion: the newest release among the fields used, naming its field", () => {
  assertEquals(
    requiredSwampVersion(
      ["transition.from", "transition.requires", "transition.limit"],
      RELEASES,
    ),
    { version: "20270110.000000.0", field: "transition.requires" },
  );
});

Deno.test("requiredSwampVersion: no field in the table needs nothing", () => {
  assertEquals(requiredSwampVersion(["transition.from"], RELEASES), undefined);
  assertEquals(requiredSwampVersion(["transition.limit"], {}), undefined);
  assertEquals(requiredSwampVersion(["constructor"], RELEASES), undefined);
});

Deno.test("decideMinSwampVersion: fills a missing minimum, refuses one too low, keeps one high enough", () => {
  const required = { version: "20261220.000000.0", field: "transition.limit" };
  assertEquals(decideMinSwampVersion(undefined, undefined), {
    kind: "unchanged",
  });
  assertEquals(decideMinSwampVersion("20261211.120000.0", undefined), {
    kind: "unchanged",
  });
  assertEquals(decideMinSwampVersion(undefined, required), {
    kind: "filled",
    required,
  });
  assertEquals(decideMinSwampVersion("20261211.120000.0", required), {
    kind: "too_low",
    declared: "20261211.120000.0",
    required,
  });
  assertEquals(decideMinSwampVersion("20261220.000000.0", required), {
    kind: "unchanged",
  });
  assertEquals(decideMinSwampVersion("20270101.000000.0", required), {
    kind: "unchanged",
  });
});

Deno.test("stampFieldReleases: THIS_RELEASE becomes the running release without its sha, and a dev build leaves it unstamped", () => {
  const releases = {
    "transition.limit": THIS_RELEASE,
    "trigger.signal": "20270201.000000.0",
  };
  assertEquals(
    stampFieldReleases(releases, "20261218.101500.0-sha.abcdef12"),
    {
      releases: {
        "transition.limit": "20261218.101500.0",
        "trigger.signal": "20270201.000000.0",
      },
      unstamped: [],
    },
  );
  assertEquals(stampFieldReleases(releases, "20260206.200442.0-sha."), {
    releases: { "trigger.signal": "20270201.000000.0" },
    unstamped: ["transition.limit"],
  });
});
