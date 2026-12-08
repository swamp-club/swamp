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

import type { Environment } from "cel-js";

export const NOW_FUNCTION_SIGNATURE = "now(): google.protobuf.Timestamp";
export const FORMAT_FUNCTION_SIGNATURE =
  "google.protobuf.Timestamp.format(string): string";
export const FORMAT_IN_ZONE_FUNCTION_SIGNATURE =
  "google.protobuf.Timestamp.format(string, string): string";

export const CLOCK_FUNCTION_SIGNATURES: readonly string[] = [
  NOW_FUNCTION_SIGNATURE,
  FORMAT_FUNCTION_SIGNATURE,
  FORMAT_IN_ZONE_FUNCTION_SIGNATURE,
];

export const SUPPORTED_DIRECTIVES = "%Y %m %d %H %M %S %L %j %a %b %z %F %T %%";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  millisecond: number;
  offsetSeconds: number;
}

export function now(): Date {
  return new Date();
}

// zone names are user text, so the cache is bounded
const ZONE_FORMATTER_LIMIT = 64;
const zoneFormatters = new Map<string, Intl.DateTimeFormat>();

function zoneFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = zoneFormatters.get(timeZone);
  if (cached) return cached;
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
      timeZoneName: "longOffset",
    });
  } catch {
    throw new Error(
      `format: unknown time zone ${
        JSON.stringify(timeZone)
      }; use an IANA name such as "America/New_York" or an offset such as "+05:30"`,
    );
  }
  if (zoneFormatters.size >= ZONE_FORMATTER_LIMIT) zoneFormatters.clear();
  zoneFormatters.set(timeZone, formatter);
  return formatter;
}

const LONG_OFFSET = /^GMT(?:([+-])(\d{2}):(\d{2})(?::(\d{2}))?)?$/;

function parseLongOffset(text: string): number {
  const match = LONG_OFFSET.exec(text);
  if (!match) throw new Error(`format: unreadable zone offset ${text}`);
  if (match[1] === undefined) return 0;
  const seconds = Number(match[2]) * 3600 + Number(match[3]) * 60 +
    Number(match[4] ?? 0);
  return match[1] === "-" ? -seconds : seconds;
}

function wallClock(instant: Date, timeZone: string | undefined): WallClock {
  if (timeZone === undefined) {
    return {
      year: instant.getUTCFullYear(),
      month: instant.getUTCMonth() + 1,
      day: instant.getUTCDate(),
      hour: instant.getUTCHours(),
      minute: instant.getUTCMinutes(),
      second: instant.getUTCSeconds(),
      millisecond: instant.getUTCMilliseconds(),
      offsetSeconds: 0,
    };
  }
  const parts: Record<string, string> = {};
  for (const part of zoneFormatter(timeZone).formatToParts(instant)) {
    parts[part.type] = part.value;
  }
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
    millisecond: instant.getUTCMilliseconds(),
    offsetSeconds: parseLongOffset(parts.timeZoneName ?? ""),
  };
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, "0");
}

// setUTCFullYear, unlike Date.UTC, does not map years 0-99 onto the 1900s
function calendarDate(clock: WallClock): Date {
  const date = new Date(0);
  date.setUTCFullYear(clock.year, clock.month - 1, clock.day);
  return date;
}

function dayOfYear(clock: WallClock): number {
  const start = new Date(0);
  start.setUTCFullYear(clock.year, 0, 1);
  return Math.round(
    (calendarDate(clock).getTime() - start.getTime()) / 86_400_000,
  ) + 1;
}

function offset(seconds: number): string {
  const sign = seconds < 0 ? "-" : "+";
  const abs = Math.abs(seconds);
  const hhmm = pad(Math.floor(abs / 3600), 2) +
    pad(Math.floor((abs % 3600) / 60), 2);
  return abs % 60 === 0 ? sign + hhmm : sign + hhmm + pad(abs % 60, 2);
}

function directive(letter: string, clock: WallClock): string {
  switch (letter) {
    case "Y":
      return pad(clock.year, 4);
    case "m":
      return pad(clock.month, 2);
    case "d":
      return pad(clock.day, 2);
    case "H":
      return pad(clock.hour, 2);
    case "M":
      return pad(clock.minute, 2);
    case "S":
      return pad(clock.second, 2);
    case "L":
      return pad(clock.millisecond, 3);
    case "j":
      return pad(dayOfYear(clock), 3);
    case "a":
      return WEEKDAYS[calendarDate(clock).getUTCDay()];
    case "b":
      return MONTHS[clock.month - 1];
    case "z":
      return offset(clock.offsetSeconds);
    case "F":
      return `${directive("Y", clock)}-${directive("m", clock)}-${
        directive("d", clock)
      }`;
    case "T":
      return `${directive("H", clock)}:${directive("M", clock)}:${
        directive("S", clock)
      }`;
    case "%":
      return "%";
    default:
      throw new Error(
        `format: unsupported directive %${letter} (supported: ${SUPPORTED_DIRECTIVES})`,
      );
  }
}

/** a strict strftime subset; an unknown directive fails rather than passing through */
export function formatTimestamp(
  instant: Date,
  layout: string,
  timeZone?: string,
): string {
  const clock = wallClock(instant, timeZone);
  let out = "";
  for (let i = 0; i < layout.length; i++) {
    const char = layout[i];
    if (char !== "%") {
      out += char;
      continue;
    }
    if (i === layout.length - 1) {
      throw new Error(
        `format: layout ends with a lone % (write %% for a percent sign)`,
      );
    }
    out += directive(layout[++i], clock);
  }
  return out;
}

export function registerClockFunctions(env: Environment): void {
  env.registerFunction(NOW_FUNCTION_SIGNATURE, now);
  env.registerFunction(
    FORMAT_FUNCTION_SIGNATURE,
    (instant: Date, layout: string) => formatTimestamp(instant, layout),
  );
  env.registerFunction(
    FORMAT_IN_ZONE_FUNCTION_SIGNATURE,
    (instant: Date, layout: string, timeZone: string) =>
      formatTimestamp(instant, layout, timeZone),
  );
}
