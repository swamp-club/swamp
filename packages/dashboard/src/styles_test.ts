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

Deno.test("styles: a hovered table row yields to the row's own background", async () => {
  const css = await Deno.readTextFile(new URL("styles.css", import.meta.url));
  const hoverRules = [
    ...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g),
  ]
    .filter(([, , body]) => /background(?:-color)?:/.test(body))
    .map(([, selector]) => selector.trim())
    .filter((selector) => /^\.data-table tr\S*:hover\S* td$/.test(selector));
  assertEquals(hoverRules, [".data-table tr:where(:hover) td"]);
});
