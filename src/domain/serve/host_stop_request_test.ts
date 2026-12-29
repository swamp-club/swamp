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
  hostStopRequestText,
  parseHostStopRequest,
} from "./host_stop_request.ts";

Deno.test("parseHostStopRequest: restart, with or without surrounding space, is a restart", () => {
  assertEquals(parseHostStopRequest("restart"), "restart");
  assertEquals(parseHostStopRequest("  restart\r\n"), "restart");
});

Deno.test("parseHostStopRequest: stop, an empty file, an unknown word or nothing readable is a stop", () => {
  assertEquals(parseHostStopRequest("stop\n"), "stop");
  assertEquals(parseHostStopRequest(""), "stop");
  assertEquals(parseHostStopRequest("Restart"), "stop");
  assertEquals(parseHostStopRequest("restart now"), "stop");
  assertEquals(parseHostStopRequest(null), "stop");
});

Deno.test("hostStopRequestText: writes the reason on its own line", () => {
  assertEquals(hostStopRequestText("stop"), "stop\n");
  assertEquals(hostStopRequestText("restart"), "restart\n");
});
