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

import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import { UserError } from "../domain/errors.ts";
import { DEVICE_GRANT_EXPIRED_CODE } from "../domain/serve/pending_grant.ts";
import { parseGrantLine } from "./grant_line.ts";
import { hostedGrantPrompt } from "./hosted_grant_prompt.ts";

const PROMPT = {
  url: "https://club.example/device",
  userCode: "ABCD-EFGH",
  expiresAt: new Date("2026-11-17T10:15:00.000Z"),
};

Deno.test("hostedGrantPrompt: the code goes on the status line alone, never in a log record", async () => {
  const records: LogRecord[] = [];
  await configure({
    sinks: { test: (record) => records.push(record) },
    loggers: [{ category: [], sinks: ["test"], lowestLevel: "debug" }],
    reset: true,
  });
  try {
    const lines: string[] = [];
    const prompt = hostedGrantPrompt((line) => lines.push(line));
    prompt.onPending(PROMPT);
    prompt.onEnded?.();
    assertEquals(lines.map(parseGrantLine), [
      {
        kind: "pending",
        grant: { ...PROMPT, expiresAt: PROMPT.expiresAt.toISOString() },
      },
      { kind: "ended" },
    ]);
    assertEquals(prompt.expiredCode, DEVICE_GRANT_EXPIRED_CODE);
    const logged = JSON.stringify(
      records.map((r) => [r.message, r.rawMessage, r.properties]),
    );
    assertStringIncludes(logged, "Waiting for an OAuth approval");
    assertEquals(logged.includes(PROMPT.userCode), false);
    assertEquals(logged.includes(PROMPT.url), false);
  } finally {
    await reset();
  }
});

Deno.test("hostedGrantPrompt: a grant that cannot be shown is refused without quoting it", () => {
  const lines: string[] = [];
  const prompt = hostedGrantPrompt((line) => lines.push(line));
  const error = assertThrows(
    () => prompt.onPending({ ...PROMPT, url: "javascript:alert(1)" }),
    UserError,
  );
  assertEquals(error.message.includes("javascript"), false);
  assertEquals(lines, []);
});
