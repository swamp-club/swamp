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
import { isAppMessage } from "./bridge.ts";

Deno.test("isAppMessage: accepts a well-formed recording start and stop", () => {
  assertEquals(isAppMessage({ kind: "audio-record-start", id: "a" }), true);
  assertEquals(
    isAppMessage({
      kind: "audio-record-start",
      id: "a",
      maxSeconds: 30,
      mimeType: "audio/webm",
    }),
    true,
  );
  assertEquals(isAppMessage({ kind: "audio-record-stop", id: "a" }), true);
});

Deno.test("isAppMessage: refuses a recording message with a bad field", () => {
  for (
    const message of [
      { kind: "audio-record-start" },
      { kind: "audio-record-start", id: "" },
      { kind: "audio-record-start", id: "x".repeat(129) },
      { kind: "audio-record-start", id: "a", maxSeconds: 0 },
      { kind: "audio-record-start", id: "a", maxSeconds: Infinity },
      { kind: "audio-record-start", id: "a", maxSeconds: "30" },
      { kind: "audio-record-start", id: "a", mimeType: "x".repeat(101) },
      { kind: "audio-record-stop", id: 7 },
    ]
  ) {
    assertEquals(isAppMessage(message), false, JSON.stringify(message));
  }
});
