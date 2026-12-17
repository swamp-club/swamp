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
import { hostRecordFrom, hostRecordOfPayload } from "./host_record.ts";

const FOUND = {
  kind: "found",
  address: "https://host.example",
  version: "20261217.0.0",
  startedBy: "daemon",
  state: "listening",
  live: true,
  uptimeMs: 60_000,
} as const;

Deno.test("hostRecordFrom: reads a found record", () => {
  assertEquals(hostRecordFrom(FOUND), FOUND);
  assertEquals(hostRecordFrom({ ...FOUND, uptimeMs: null })?.kind, "found");
});

Deno.test("hostRecordFrom: reads an absent or unreadable record, dropping anything else sent with it", () => {
  assertEquals(hostRecordFrom({ kind: "absent" }), { kind: "absent" });
  assertEquals(
    hostRecordFrom({ kind: "unreadable", reason: "/home/op" }),
    { kind: "unreadable" },
  );
});

Deno.test("hostRecordFrom: drops fields it does not know", () => {
  assertEquals(hostRecordFrom({ ...FOUND, pid: 4242 }), FOUND);
});

Deno.test("hostRecordFrom: a reply out of shape or out of bounds is no record", () => {
  for (
    const reply of [
      null,
      "found",
      {},
      { kind: "other" },
      { ...FOUND, address: "" },
      { ...FOUND, address: "x".repeat(2049) },
      { ...FOUND, version: 7 },
      { ...FOUND, version: "v".repeat(129) },
      { ...FOUND, startedBy: "cron" },
      { ...FOUND, state: "crashed" },
      { ...FOUND, live: "yes" },
      { ...FOUND, uptimeMs: -1 },
      { ...FOUND, uptimeMs: Infinity },
      { ...FOUND, uptimeMs: "60000" },
    ]
  ) {
    assertEquals(hostRecordFrom(reply), null, JSON.stringify(reply));
  }
});

Deno.test("hostRecordOfPayload: reads the record under data, and nothing else", () => {
  assertEquals(hostRecordOfPayload({ data: FOUND }), FOUND);
  assertEquals(hostRecordOfPayload(FOUND), null);
  assertEquals(hostRecordOfPayload(null), null);
});
