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

import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  SERVE_VIA_HOST_GATE_VARIABLE,
  SERVE_VIA_HOST_VARIABLE_DEPRECATED,
  serveViaHostOptIn,
} from "./serve_via_host_gate.ts";

const VALUES: [string | undefined, "variable" | null][] = [
  ["1", "variable"],
  [undefined, null],
  ["", null],
  ["0", null],
  ["true", null],
  ["yes", null],
  [" 1", null],
  ["1 ", null],
];

const envWith = (value: string | undefined) => (name: string) =>
  name === SERVE_VIA_HOST_GATE_VARIABLE ? value : undefined;

Deno.test("serveViaHostOptIn: without the flag, only 1 in the variable asks for the attached start", () => {
  for (const [value, expected] of VALUES) {
    assertEquals(
      serveViaHostOptIn(false, envWith(value)),
      expected,
      String(value),
    );
  }
});

Deno.test("serveViaHostOptIn: the flag wins whatever the variable says", () => {
  for (const [value] of VALUES) {
    assertEquals(serveViaHostOptIn(true, envWith(value)), "flag");
  }
});

Deno.test("SERVE_VIA_HOST_VARIABLE_DEPRECATED: names the variable and the flag that replaces it", () => {
  assertStringIncludes(
    SERVE_VIA_HOST_VARIABLE_DEPRECATED,
    SERVE_VIA_HOST_GATE_VARIABLE,
  );
  assertStringIncludes(
    SERVE_VIA_HOST_VARIABLE_DEPRECATED,
    "swamp serve --via-host",
  );
});
