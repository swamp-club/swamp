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

import { assert, assertEquals } from "@std/assert";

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

Deno.test("styles: a selected host console row's colour is no state pill's own, in light or dark", async () => {
  const read = (path: string) =>
    Deno.readTextFile(new URL(path, import.meta.url));
  // the start page has a palette of its own
  const [palettes] = (await read("styles.css")).split(".start-page {");
  const valuesOf = (token: string) =>
    [...palettes.matchAll(new RegExp(`^\\s*${token}:\\s*([^;]+);`, "gm"))]
      .map(([, value]) => value);
  const backgrounds = (css: string, selector: RegExp) =>
    [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .filter(([, of]) => selector.test(of.trim()))
      .flatMap(([, , body]) =>
        body.match(/background:\s*var\((--[\w-]+)\)/)?.[1] ?? []
      );
  const selected = backgrounds(
    await read("styles/host_console.css"),
    /tr\.is-selected( td)?$/,
  );
  const pills = backgrounds(
    await read("styles/inline-shell.css"),
    /^\.status-pill--/,
  );
  assertEquals(selected.length, 2, "as a table and as stacked rows");
  assert(pills.length > 0);
  for (const row of selected) {
    const rowValues = valuesOf(row);
    assertEquals(rowValues.length, 3, "light, dark by system, dark by choice");
    for (const pill of pills) {
      valuesOf(pill).forEach((value, i) =>
        assert(value !== rowValues[i], `${row} and ${pill} are both ${value}`)
      );
    }
  }
});
