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
import { opensDetails, ROW_ACTION_CELL } from "./workspace_row_click.ts";

const click = {
  button: 0,
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  defaultPrevented: false,
};

/** a click target inside an element that `selector` names, or in the open row */
function inside(selector: string | null) {
  return {
    closest: (asked: string) =>
      selector !== null && asked.split(", ").includes(selector) ? {} : null,
  };
}

Deno.test("opensDetails: a plain click on the row itself opens its details", () => {
  assertEquals(opensDetails(click, inside(null), ""), true);
});

Deno.test("opensDetails: a click on a link, a button or anywhere in the action cell does not", () => {
  for (const selector of ["a", "button", `.${ROW_ACTION_CELL}`]) {
    assertEquals(opensDetails(click, inside(selector), ""), false, selector);
  }
});

Deno.test("opensDetails: a modified, middle or already handled click does not", () => {
  for (
    const change of [
      { ctrlKey: true },
      { metaKey: true },
      { shiftKey: true },
      { altKey: true },
      { button: 1 },
      { defaultPrevented: true },
    ]
  ) {
    assertEquals(
      opensDetails({ ...click, ...change }, inside(null), ""),
      false,
      JSON.stringify(change),
    );
  }
});

Deno.test("opensDetails: a click that ends a text selection does not", () => {
  assertEquals(opensDetails(click, inside(null), "edge-dns"), false);
});
