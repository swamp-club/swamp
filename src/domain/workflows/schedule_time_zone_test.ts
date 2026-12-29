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

import { assert, assertEquals, assertFalse } from "@std/assert";
import {
  isValidScheduleTimeZone,
  ScheduleTimeZoneSchema,
} from "./schedule_time_zone.ts";

Deno.test("isValidScheduleTimeZone: accepts IANA zone names", () => {
  for (
    const zone of ["UTC", "Europe/Berlin", "America/Los_Angeles", "Etc/GMT+5"]
  ) {
    assert(isValidScheduleTimeZone(zone), zone);
  }
});

Deno.test("isValidScheduleTimeZone: refuses offsets, unknown names and empty strings", () => {
  for (
    const zone of ["", "+05:30", "-08:00", "Mars/Olympus_Mons", "PST8PDT/x"]
  ) {
    assertFalse(isValidScheduleTimeZone(zone), zone);
  }
});

Deno.test("isValidScheduleTimeZone: refuses an overlong name before reaching Intl", () => {
  assertFalse(isValidScheduleTimeZone("Europe/" + "a".repeat(100)));
});

Deno.test("ScheduleTimeZoneSchema: the message names an IANA example", () => {
  const parsed = ScheduleTimeZoneSchema.safeParse("Nowhere/Land");
  assertFalse(parsed.success);
  assertEquals(
    parsed.error.issues[0].message,
    'Invalid time zone: must be an IANA time zone name such as "Europe/Berlin" or "UTC"',
  );
});
