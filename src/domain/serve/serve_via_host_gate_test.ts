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
  isServeViaHostEnabled,
  SERVE_VIA_HOST_GATE_VARIABLE,
} from "./serve_via_host_gate.ts";

Deno.test("isServeViaHostEnabled: only 1 turns the attached path on", () => {
  const cases: [string | undefined, boolean][] = [
    ["1", true],
    [undefined, false],
    ["", false],
    ["0", false],
    ["true", false],
    ["yes", false],
    [" 1", false],
    ["1 ", false],
  ];
  for (const [value, expected] of cases) {
    assertEquals(
      isServeViaHostEnabled((name) =>
        name === SERVE_VIA_HOST_GATE_VARIABLE ? value : undefined
      ),
      expected,
      String(value),
    );
  }
});
