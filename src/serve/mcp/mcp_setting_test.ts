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
import { MCP_REFUSED_WITHOUT_AUTH, mcpSettingRefusal } from "./mcp_setting.ts";

Deno.test("mcpSettingRefusal: mcp is refused under auth mode none", () => {
  assertEquals(mcpSettingRefusal(true, "none"), MCP_REFUSED_WITHOUT_AUTH);
});

Deno.test("mcpSettingRefusal: mcp stands under token and oauth, and off is never refused", () => {
  assertEquals(mcpSettingRefusal(true, "token"), null);
  assertEquals(mcpSettingRefusal(true, "oauth"), null);
  assertEquals(mcpSettingRefusal(false, "none"), null);
});
