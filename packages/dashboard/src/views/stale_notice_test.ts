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
import { staleNoticeText } from "./stale_notice.ts";

Deno.test("staleNoticeText: names the other method when the latest version came from it", () => {
  assertEquals(
    staleNoticeText(
      "@swamp/method-summary",
      { version: 305, methodName: "fetch_overview" },
      306,
      { version: 306, methodName: "fetch_files" },
    ),
    {
      kind: "other-method",
      reportName: "@swamp/method-summary",
      currentMethod: "fetch_overview",
      latestMethod: "fetch_files",
      current: 305,
      latest: 306,
    },
  );
});

Deno.test("staleNoticeText: says the same method wrote the latest version", () => {
  assertEquals(
    staleNoticeText(
      "@swamp/method-summary",
      { version: 305, methodName: "fetch_files" },
      306,
      { version: 306, methodName: "fetch_files" },
    ).kind,
    "same-method",
  );
});

Deno.test("staleNoticeText: a version written before methods were recorded says so", () => {
  assertEquals(
    staleNoticeText(
      "@swamp/method-summary",
      { version: 305 },
      306,
      { version: 306, methodName: "fetch_files" },
    ).kind,
    "method-unrecorded",
  );
});

Deno.test("staleNoticeText: stays plain for data that is not a report", () => {
  assertEquals(
    staleNoticeText(undefined, { version: 1 }, 2, { version: 2 }),
    { kind: "plain", current: 1, latest: 2 },
  );
});

Deno.test("staleNoticeText: stays plain until the latest version's metadata matches the newest version", () => {
  const current = { version: 305, methodName: "fetch_overview" };
  assertEquals(
    staleNoticeText("@swamp/method-summary", current, 306, null).kind,
    "plain",
  );
  assertEquals(
    staleNoticeText("@swamp/method-summary", current, 307, {
      version: 306,
      methodName: "fetch_files",
    }).kind,
    "plain",
  );
});
