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
import { getLogLevels } from "@logtape/logtape";
import { parseChildLogLine } from "./child_log_line.ts";

const line = (fields: Record<string, unknown>) =>
  JSON.stringify({ status: "log", category: "serve.auth", ...fields });

Deno.test("parseChildLogLine: reads a record at every level", () => {
  for (const level of getLogLevels()) {
    assertEquals(parseChildLogLine(line({ level, message: "said" })), {
      level,
      message: "said",
    });
  }
});

Deno.test("parseChildLogLine: null for anything that is not a log record", () => {
  for (
    const other of [
      "",
      "plain text",
      "null",
      "[]",
      '"log"',
      '{"status":"stopping"}',
      '{"status":"listening","port":7,"level":"info","message":"x"}',
      line({ message: "no level" }),
      line({ level: "info" }),
      line({ level: "loud", message: "x" }),
      line({ level: "toString", message: "x" }),
      line({ level: 3, message: "x" }),
      line({ level: "info", message: { not: "text" } }),
      '{"status":"log","level":"loud","category":"a","message":"cut',
      '{"status":"log","level":"error","catego',
      '{"status":"stopping","note":"cut',
    ]
  ) {
    assertEquals(parseChildLogLine(other), null, other);
  }
});

Deno.test("parseChildLogLine: a line cut inside its message keeps its level and what was read", () => {
  assertEquals(
    parseChildLogLine(
      '{"status":"log","level":"error","category":"a\\"b","message":"long \\n te',
    ),
    { level: "error", message: "long \\n te" },
  );
  assertEquals(
    parseChildLogLine(
      '{"status":"log","level":"error","category":"a","message":"whole","timest',
    ),
    { level: "error", message: "whole" },
  );
});
