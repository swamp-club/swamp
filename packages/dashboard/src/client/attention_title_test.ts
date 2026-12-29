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
import { attentionTitle } from "./attention_title.ts";

Deno.test("attentionTitle: leads with the number, replaces an earlier one, and drops it at zero", () => {
  assertEquals(attentionTitle("Swamp Dashboard", 3), "(3) Swamp Dashboard");
  assertEquals(attentionTitle("(3) Acme Dashboard", 12), "(12) Acme Dashboard");
  assertEquals(attentionTitle("(12) Acme Dashboard", 0), "Acme Dashboard");
  assertEquals(attentionTitle("Swamp Dashboard", 0), "Swamp Dashboard");
});
