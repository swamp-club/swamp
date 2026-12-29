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
import fc from "fast-check";
import { parsePendingGrant } from "../domain/serve/pending_grant.ts";
import { formatGrantLine, parseGrantLine } from "./grant_line.ts";
import { parseListeningLine } from "./listening_line.ts";

const GRANT = fc.record({
  url: fc.webUrl({ withQueryParameters: true }),
  userCode: fc.stringMatching(/^[A-Z0-9-]{1,64}$/),
  expiresAt: fc.integer({ min: 0, max: 4_000_000_000_000 }).map((ms) =>
    new Date(ms).toISOString()
  ),
}).map((fields) => parsePendingGrant(fields)).filter((grant) => grant !== null);

Deno.test("parseGrantLine: reads back any grant a serve prints, on one line no listening line is mistaken for", () => {
  fc.assert(fc.property(GRANT, (grant) => {
    const line = formatGrantLine(grant);
    assertEquals(line.includes("\n"), false);
    assertEquals(parseGrantLine(line), { kind: "pending", grant });
    assertEquals(parseListeningLine(line), null);
  }));
  assertEquals(parseGrantLine(formatGrantLine(null)), { kind: "ended" });
});

Deno.test("parseGrantLine: never throws, and null for anything else", () => {
  fc.assert(fc.property(fc.oneof(fc.string(), fc.json()), (line) => {
    assertEquals(parseGrantLine(line), null);
  }));
  for (
    const line of [
      '{"status":"listening","port":7,"authMode":"none"}',
      '{"status":"oauth-approval"}',
      '{"status":"oauth-approval","url":"javascript:1","userCode":"A","expiresAt":"2026-11-17T10:15:00.000Z"}',
    ]
  ) assertEquals(parseGrantLine(line), null);
});
