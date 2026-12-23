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
import { approvalOf } from "./approval.ts";

const NOW = new Date("2026-11-17T10:00:00.000Z");
const PROVIDER = "https://club.example";

const of = (url: string, provider: string | null = PROVIDER) =>
  approvalOf(
    { url, userCode: "ABCD", expiresAt: "2026-11-17T10:01:30.900Z" },
    provider,
    NOW,
  );

Deno.test("approvalOf: a URL on the root's provider is a link, with the time left by the root's clock", () => {
  assertEquals(of("https://club.example/device?user_code=ABCD"), {
    code: "ABCD",
    url: "https://club.example/device?user_code=ABCD",
    host: "club.example",
    link: "https://club.example/device?user_code=ABCD",
    secondsLeft: 90,
  });
  assertEquals(
    of("https://club.example/d", "https://CLUB.example/").link,
    "https://club.example/d",
  );
});

Deno.test("approvalOf: a URL anywhere else is never a link, and says where it leads", () => {
  for (
    const url of [
      "https://evil.example/device",
      "https://club.example.evil.example/device",
      "https://club.example:8443/device",
      "http://club.example/device",
      "https://club.example@evil.example/device",
      "https://user:pw@club.example/device",
      "https://sub.club.example/device",
    ]
  ) {
    const approval = of(url);
    assertEquals(approval.link, null, url);
    assertEquals(approval.host, new URL(url).host);
  }
  const url = "https://club.example/device";
  assertEquals(of(url, null).link, null, "a root with no provider");
  assertEquals(of(url, "").link, null, "an empty provider");
  assertEquals(of("http://localhost:9/d", "http://localhost:9").link, null);
});

Deno.test("approvalOf: a code past its time has none left", () => {
  const grant = {
    url: "https://club.example/d",
    userCode: "A",
    expiresAt: "2026-11-17T09:00:00.000Z",
  };
  assertEquals(approvalOf(grant, PROVIDER, NOW).secondsLeft, 0);
});
