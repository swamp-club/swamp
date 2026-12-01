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

import { isLogLevel, type LogLevel } from "@logtape/logtape";

export interface ChildLogRecord {
  readonly level: LogLevel;
  readonly message: string;
}

// a record longer than the reader's line limit arrives cut, so it is not JSON
const CUT_LOG_LINE =
  /^\{"status":"log","level":"([a-z]+)","category":"(?:[^"\\]|\\.)*","message":"((?:[^"\\]|\\.)*)/s;

/** null for any line that is not a log record, such as another status line */
export function parseChildLogLine(line: string): ChildLogRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    const cut = CUT_LOG_LINE.exec(line);
    return cut === null ? null : recordOf(cut[1], cut[2]);
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const { status, level, message } = parsed as Record<string, unknown>;
  return status === "log" ? recordOf(level, message) : null;
}

function recordOf(level: unknown, message: unknown): ChildLogRecord | null {
  if (typeof level !== "string" || !isLogLevel(level)) return null;
  return typeof message === "string" ? { level, message } : null;
}
