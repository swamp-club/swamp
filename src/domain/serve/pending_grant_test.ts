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
import {
  grantExpired,
  MAX_GRANT_URL_CHARS,
  parsePendingGrant,
} from "./pending_grant.ts";

const GRANT = {
  url: "https://club.example/device?user_code=ABCD-EFGH",
  userCode: "ABCD-EFGH",
  expiresAt: "2026-11-17T10:15:00.000Z",
};

Deno.test("parsePendingGrant: keeps a well formed grant as it is", () => {
  assertEquals(parsePendingGrant(GRANT), GRANT);
});

Deno.test("parsePendingGrant: null for a field a page or terminal cannot show as it is", () => {
  const bad: Partial<Record<keyof typeof GRANT, unknown>>[] = [
    { url: "javascript:alert(1)" },
    { url: "data:text/html,x" },
    { url: "file:///etc/passwd" },
    { url: "/device" },
    { url: 5 },
    { url: `https://club.example/${"x".repeat(MAX_GRANT_URL_CHARS)}` },
    // short as sent, too long once escaped
    { url: `https://club.example/${"é".repeat(MAX_GRANT_URL_CHARS / 3)}` },
    { userCode: "" },
    { userCode: "ABCD EFGH" },
    { userCode: "ABCD\x1b[31m" },
    { userCode: "А".repeat(4) },
    { userCode: "A".repeat(65) },
    { userCode: null },
    { expiresAt: "soon" },
    { expiresAt: 5 },
  ];
  for (const fields of bad) {
    assertEquals(
      parsePendingGrant({ ...GRANT, ...fields }),
      null,
      JSON.stringify(fields).slice(0, 60),
    );
  }
});

Deno.test("parsePendingGrant: control characters and a lookalike host come out escaped", () => {
  const url = (value: string) =>
    parsePendingGrant({ ...GRANT, url: value })?.url;
  assertEquals(
    url("https://club.example/\x1b[31m"),
    "https://club.example/%1B[31m",
  );
  assertEquals(url("https://сlub.example/"), "https://xn--lub-3ed.example/");
});

Deno.test("grantExpired: at its expiry a code is no longer usable", () => {
  const at = Date.parse(GRANT.expiresAt);
  assertEquals(grantExpired(GRANT, at - 1), false);
  assertEquals(grantExpired(GRANT, at), true);
});
