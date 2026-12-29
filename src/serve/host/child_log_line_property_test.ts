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
import { getLogLevels, type LogRecord } from "@logtape/logtape";
import fc from "fast-check";
import { jsonLogLine } from "../../infrastructure/logging/log_format.ts";
import { parseChildLogLine } from "./child_log_line.ts";

const arbRecord = fc.record({
  level: fc.constantFrom(...getLogLevels()),
  category: fc.array(fc.string(), { maxLength: 4 }),
  message: fc.string({ unit: "binary", maxLength: 200 }),
});

function recordOf(
  { level, category, message }: typeof arbRecord extends fc.Arbitrary<infer T>
    ? T
    : never,
): LogRecord {
  return {
    level,
    category,
    message: [message],
    rawMessage: message,
    timestamp: 0,
    properties: {},
  };
}

Deno.test("parseChildLogLine: any record jsonLogLine writes comes back with its level and message", () => {
  fc.assert(fc.property(arbRecord, (fields) => {
    const line = jsonLogLine(recordOf(fields));
    assertEquals(line.includes("\n"), false);
    assertEquals(parseChildLogLine(line), {
      level: fields.level,
      message: JSON.parse(line).message,
    });
  }));
});

Deno.test("parseChildLogLine: a record cut anywhere in or after its message keeps its level", () => {
  fc.assert(fc.property(arbRecord, fc.nat(), (fields, seed) => {
    const line = jsonLogLine(recordOf(fields));
    const start = line.indexOf('"message":"') + '"message":"'.length;
    const cut = start + seed % (line.length - start);
    assertEquals(parseChildLogLine(line.slice(0, cut))?.level, fields.level);
  }));
});
