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

import { z } from "zod";

// zone names are at most a few dozen characters; this caps what reaches Intl
const TIME_ZONE_MAX_LENGTH = 64;

/** an IANA zone name Intl knows; bare offsets are refused, Etc/GMT+5 is not */
export function isValidScheduleTimeZone(timeZone: string): boolean {
  if (timeZone.length === 0 || timeZone.length > TIME_ZONE_MAX_LENGTH) {
    return false;
  }
  // Intl accepts "+05:30" as a zone, but a schedule names a place, not an offset
  if (/^[+-]/.test(timeZone)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

export const SCHEDULE_TIME_ZONE_MESSAGE =
  'must be an IANA time zone name such as "Europe/Berlin" or "UTC"';

export const ScheduleTimeZoneSchema = z.string().refine(
  isValidScheduleTimeZone,
  { message: `Invalid time zone: ${SCHEDULE_TIME_ZONE_MESSAGE}` },
);
