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

import { assert, assertEquals, assertThrows } from "@std/assert";
import { Environment } from "cel-js";
import {
  formatTimestamp,
  now,
  registerClockFunctions,
  SUPPORTED_DIRECTIVES,
} from "./cel_clock.ts";

const LEAP_DAY = new Date("2024-02-29T03:04:05.006Z");

Deno.test("formatTimestamp: each directive renders the UTC wall clock", () => {
  const cases: Array<[string, string]> = [
    ["%Y", "2024"],
    ["%m", "02"],
    ["%d", "29"],
    ["%H", "03"],
    ["%M", "04"],
    ["%S", "05"],
    ["%L", "006"],
    ["%j", "060"],
    ["%a", "Thu"],
    ["%b", "Feb"],
    ["%z", "+0000"],
    ["%F", "2024-02-29"],
    ["%T", "03:04:05"],
    ["%%", "%"],
  ];
  for (const [layout, expected] of cases) {
    assertEquals(formatTimestamp(LEAP_DAY, layout), expected, layout);
  }
});

Deno.test("formatTimestamp: text outside directives is copied as written", () => {
  assertEquals(
    formatTimestamp(LEAP_DAY, "Y-m-d since %F at %H:%M, 100%%"),
    "Y-m-d since 2024-02-29 at 03:04, 100%",
  );
  assertEquals(formatTimestamp(LEAP_DAY, ""), "");
});

Deno.test("formatTimestamp: pads small years and counts the last day of a leap year", () => {
  assertEquals(
    formatTimestamp(new Date("0005-03-01T00:00:00Z"), "%Y %j"),
    "0005 060",
  );
  assertEquals(
    formatTimestamp(new Date("2024-12-31T23:59:59.999Z"), "%j %T.%L"),
    "366 23:59:59.999",
  );
  assertEquals(
    formatTimestamp(new Date("0001-01-01T00:00:00Z"), "%F %a %j"),
    "0001-01-01 Mon 001",
  );
});

Deno.test("formatTimestamp: an unsupported directive fails and lists the supported set", () => {
  for (const layout of ["%Q", "%Y-%e", "%y", "%f", "%s"]) {
    const error = assertThrows(() => formatTimestamp(LEAP_DAY, layout), Error);
    assert(error.message.includes("unsupported directive"), layout);
    assert(error.message.includes(SUPPORTED_DIRECTIVES), layout);
  }
});

Deno.test("formatTimestamp: a lone trailing % fails rather than printing it", () => {
  assertThrows(
    () => formatTimestamp(LEAP_DAY, "%F%"),
    Error,
    "lone %",
  );
});

Deno.test("formatTimestamp: an IANA zone follows daylight saving in both directions", () => {
  const ny = "America/New_York";
  assertEquals(
    formatTimestamp(new Date("2026-03-08T06:59:59Z"), "%F %T %z", ny),
    "2026-03-08 01:59:59 -0500",
  );
  assertEquals(
    formatTimestamp(new Date("2026-03-08T07:00:00Z"), "%F %T %z", ny),
    "2026-03-08 03:00:00 -0400",
  );
  assertEquals(
    formatTimestamp(new Date("2026-11-01T05:30:00Z"), "%T %z", ny),
    "01:30:00 -0400",
  );
  assertEquals(
    formatTimestamp(new Date("2026-11-01T06:30:00Z"), "%T %z", ny),
    "01:30:00 -0500",
  );
});

Deno.test("formatTimestamp: a zone moves the date, day of year and weekday", () => {
  assertEquals(
    formatTimestamp(
      new Date("2026-12-31T23:30:00Z"),
      "%F %j %a %b %z",
      "Asia/Tokyo",
    ),
    "2027-01-01 001 Fri Jan +0900",
  );
});

Deno.test("formatTimestamp: fixed offsets, midnight and milliseconds in a zone", () => {
  assertEquals(
    formatTimestamp(
      new Date("2026-01-01T00:00:00.250Z"),
      "%F %T.%L %z",
      "-09:30",
    ),
    "2025-12-31 14:30:00.250 -0930",
  );
  assertEquals(
    formatTimestamp(new Date("2026-01-01T18:30:00Z"), "%F %T %z", "+05:30"),
    "2026-01-02 00:00:00 +0530",
  );
  assertEquals(
    formatTimestamp(LEAP_DAY, "%F %T.%L %z", "UTC"),
    formatTimestamp(LEAP_DAY, "%F %T.%L %z"),
  );
});

Deno.test("formatTimestamp: a historical offset with seconds keeps them in %z", () => {
  assertEquals(
    formatTimestamp(
      new Date("1905-12-31T18:38:49.999Z"),
      "%F %T %z",
      "Asia/Kolkata",
    ),
    "1905-12-31 23:59:59 +052110",
  );
});

Deno.test("formatTimestamp: an unknown zone fails and names it", () => {
  for (const zone of ["", "Z", "+5", "Not/AZone", "America/Nowhere"]) {
    const error = assertThrows(
      () => formatTimestamp(LEAP_DAY, "%F", zone),
      Error,
      "unknown time zone",
    );
    assert(error.message.includes(JSON.stringify(zone)), zone);
  }
});

Deno.test("formatTimestamp: many distinct zones keep working past the formatter cache bound", () => {
  for (let minutes = -720; minutes <= 840; minutes += 15) {
    const sign = minutes < 0 ? "-" : "+";
    const abs = Math.abs(minutes);
    const zone = `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${
      String(abs % 60).padStart(2, "0")
    }`;
    assertEquals(
      formatTimestamp(new Date(0), "%z", zone),
      zone.replace(":", ""),
    );
  }
});

Deno.test("now: returns the current instant", () => {
  const before = Date.now();
  const value = now();
  const after = Date.now();
  assert(value instanceof Date);
  assert(value.getTime() >= before && value.getTime() <= after);
});

Deno.test("registerClockFunctions: now(), format and duration arithmetic evaluate and check", () => {
  const env = new Environment({ unlistedVariablesAreDyn: true });
  registerClockFunctions(env);
  assertEquals(
    env.evaluate(
      "(timestamp('2026-12-08T10:00:00Z') - duration('72h')).format('%F')",
    ),
    "2026-12-05",
  );
  assertEquals(
    env.evaluate(
      "timestamp('2026-12-08T10:00:00Z').format('%H:%M', 'Asia/Kolkata')",
    ),
    "15:30",
  );
  assert(env.evaluate("now() > timestamp('2026-01-01T00:00:00Z')"));
  assert(env.check("now().format('%F')").valid);
  assert(env.check("now().format('%F', 'UTC')").valid);
  assertEquals(env.check("now().format(1)").valid, false);
  assertEquals(env.check("now(1)").valid, false);
  assertEquals(env.check("'x'.format('%F')").valid, false);
});
