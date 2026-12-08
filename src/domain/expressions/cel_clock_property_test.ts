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

import { assertEquals, assertMatch } from "@std/assert";
import fc from "fast-check";
import { Environment } from "cel-js";
import { formatTimestamp } from "./cel_clock.ts";

const CEL_RANGE = fc.date({
  min: new Date("0001-01-01T00:00:00.000Z"),
  max: new Date("9999-12-31T23:59:59.999Z"),
  noInvalidDate: true,
});

const QUARTER_HOUR_OFFSETS = fc.integer({ min: -48, max: 56 }).map((q) =>
  q * 15
);

function offsetZone(minutes: number): string {
  const abs = Math.abs(minutes);
  return `${minutes < 0 ? "-" : "+"}${
    String(Math.floor(abs / 60)).padStart(2, "0")
  }:${String(abs % 60).padStart(2, "0")}`;
}

Deno.test("formatTimestamp: an ISO layout in UTC reproduces toISOString", () => {
  fc.assert(
    fc.property(CEL_RANGE, (instant) => {
      assertEquals(
        formatTimestamp(instant, "%FT%T.%LZ"),
        instant.toISOString(),
      );
    }),
  );
});

Deno.test("formatTimestamp: a fixed offset is the UTC wall clock shifted by it", () => {
  fc.assert(
    fc.property(
      fc.date({
        min: new Date("1000-01-01T00:00:00.000Z"),
        max: new Date("9000-12-31T23:59:59.999Z"),
        noInvalidDate: true,
      }),
      QUARTER_HOUR_OFFSETS,
      (instant, minutes) => {
        const shifted = new Date(instant.getTime() + minutes * 60_000);
        assertEquals(
          formatTimestamp(instant, "%F %T.%L %j %a %b", offsetZone(minutes)),
          formatTimestamp(shifted, "%F %T.%L %j %a %b"),
        );
      },
    ),
  );
});

Deno.test("formatTimestamp: every directive output has its fixed width", () => {
  fc.assert(
    fc.property(
      CEL_RANGE,
      fc.constantFrom("UTC", "America/New_York", "Asia/Kolkata", "+14:00"),
      (instant, zone) => {
        const [fixed, offset] = formatTimestamp(
          instant,
          "%m|%d|%H|%M|%S|%L|%j|%a|%b %z",
          zone,
        ).split(" ");
        assertEquals(
          fixed.split("|").map((part) => part.length),
          [2, 2, 2, 2, 2, 3, 3, 3, 3],
        );
        assertMatch(offset, /^[+-]\d{4}(\d{2})?$/);
      },
    ),
  );
});

Deno.test("formatTimestamp: %H in a zone agrees with cel-js getHours in that zone", () => {
  const env = new Environment({ unlistedVariablesAreDyn: true });
  fc.assert(
    fc.property(
      fc.date({
        min: new Date("1990-01-01T00:00:00.000Z"),
        max: new Date("2090-12-31T23:59:59.999Z"),
        noInvalidDate: true,
      }),
      fc.constantFrom(
        "UTC",
        "America/New_York",
        "Europe/London",
        "Asia/Kolkata",
        "Australia/Adelaide",
        "+05:30",
        "-09:30",
      ),
      (instant, zone) => {
        const hour = Number(formatTimestamp(instant, "%H", zone));
        // cel-js re-parses the zoned wall clock in host local time, which a
        // host daylight-saving gap shifts; those instants are skipped
        const wall = instant.toLocaleString("en-US", { timeZone: zone });
        fc.pre(new Date(wall).toLocaleString("en-US") === wall);
        const celHour = env.evaluate("t.getHours(z)", { t: instant, z: zone });
        assertEquals(BigInt(hour), celHour);
      },
    ),
  );
});
