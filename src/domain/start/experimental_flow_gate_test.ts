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
  EXPERIMENTAL_FLOW_GATE_VARIABLE,
  isExperimentalFlowEnabled,
} from "./experimental_flow_gate.ts";

Deno.test("isExperimentalFlowEnabled: only the value 1 turns it on", () => {
  assertEquals(EXPERIMENTAL_FLOW_GATE_VARIABLE, "SWAMP_EXPERIMENTAL_FLOW");
  const env = (value: string | undefined) => (name: string) =>
    name === EXPERIMENTAL_FLOW_GATE_VARIABLE ? value : undefined;
  assertEquals(isExperimentalFlowEnabled(env("1")), true);
  for (const value of [undefined, "", "0", "true", "yes", " 1"]) {
    assertEquals(isExperimentalFlowEnabled(env(value)), false, String(value));
  }
});
