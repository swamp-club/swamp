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
import {
  instanceStartedAt,
  serverVersionFrom,
  serverVersionTitle,
} from "./server_version.ts";

Deno.test("serverVersionFrom: drops a -sha tail that repeats the SHA", () => {
  assertEquals(
    serverVersionFrom({
      version: "20261207.185327.0-sha.acf28990",
      gitSha: "acf28990",
      capabilities: ["literal-inputs"],
    }),
    {
      version: "20261207.185327.0-sha.acf28990",
      gitSha: "acf28990",
      shortVersion: "20261207.185327.0",
    },
  );
});

Deno.test("serverVersionFrom: drops the empty -sha tail of a dev build", () => {
  assertEquals(
    serverVersionFrom({ version: "20260206.200442.0-sha.", gitSha: "" })
      ?.shortVersion,
    "20260206.200442.0",
  );
});

Deno.test("serverVersionFrom: keeps a -sha tail that names another SHA", () => {
  assertEquals(
    serverVersionFrom({ version: "1.0.0-sha.deadbeef", gitSha: "acf28990" })
      ?.shortVersion,
    "1.0.0-sha.deadbeef",
  );
});

Deno.test("serverVersionFrom: reads a missing or non-string SHA as none", () => {
  assertEquals(serverVersionFrom({ version: "1.2.3" })?.gitSha, "");
  assertEquals(
    serverVersionFrom({ version: "1.2.3", gitSha: 42 })?.gitSha,
    "",
  );
});

Deno.test("serverVersionFrom: refuses a reply with no usable version", () => {
  assertEquals(serverVersionFrom(null), null);
  assertEquals(serverVersionFrom("1.2.3"), null);
  assertEquals(serverVersionFrom({}), null);
  assertEquals(serverVersionFrom({ version: 7, gitSha: "abc" }), null);
  assertEquals(serverVersionFrom({ version: "  " }), null);
  assertEquals(serverVersionFrom({ version: "x".repeat(129) }), null);
});

Deno.test("serverVersionFrom: drops an over-long SHA but keeps the version", () => {
  assertEquals(
    serverVersionFrom({ version: "1.2.3", gitSha: "a".repeat(129) }),
    { version: "1.2.3", gitSha: "", shortVersion: "1.2.3" },
  );
});

Deno.test("instanceStartedAt: names the minute the instance started in", () => {
  const minute = Date.UTC(2026, 11, 9, 10, 4);
  const start = minute + 35_000;
  // the same start read from a fresh snapshot and from one 5 s old
  assertEquals(instanceStartedAt(5_000, start + 5_000), minute);
  assertEquals(instanceStartedAt(65_000, start + 70_000), minute);
});

Deno.test("serverVersionTitle: adds when the instance started", () => {
  const now = Date.UTC(2026, 11, 9, 15, 0);
  const title = serverVersionTitle(
    serverVersionFrom({
      version: "20261207.185327.0-sha.acf28990",
      gitSha: "acf28990",
    })!,
    3 * 3_600_000,
    now,
  );
  assert(
    title.startsWith(
      "swamp 20261207.185327.0-sha.acf28990 (acf28990), started ",
    ),
  );
  assertEquals(
    serverVersionTitle(serverVersionFrom({ version: "1.2.3" })!, null, now),
    "swamp 1.2.3",
  );
});

Deno.test("serverVersionFrom: reads the serve's registered workspace name", () => {
  assertEquals(
    serverVersionFrom({ version: "1.2.3", workspaceName: "infra" })
      ?.workspaceName,
    "infra",
  );
});

Deno.test("serverVersionFrom: drops a workspace name that is missing, blank, not a string or over-long", () => {
  for (const workspaceName of [undefined, "", "  ", 42, "x".repeat(129)]) {
    const parsed = serverVersionFrom({ version: "1.2.3", workspaceName });
    assert(parsed !== null);
    assert(!("workspaceName" in parsed), String(workspaceName));
  }
});
