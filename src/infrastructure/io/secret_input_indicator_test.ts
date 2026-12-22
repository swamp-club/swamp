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
  INDICATOR_WIDTH,
  indicatorSeparator,
  SecretInputIndicator,
} from "./secret_input_indicator.ts";

function shownWhile(edits: number): string[] {
  const indicator = new SecretInputIndicator();
  const shown = [indicator.text];
  for (let i = 0; i < edits; i++) {
    if (indicator.edited(false)) shown.push(indicator.text);
  }
  for (let i = 0; i < 10; i++) {
    if (indicator.tick()) shown.push(indicator.text);
  }
  return shown;
}

Deno.test("SecretInputIndicator: one character and a thousand look the same", () => {
  assertEquals(shownWhile(1), shownWhile(1000));
});

function screenAfter(output: string): { row: string; cursor: number } {
  const cells: string[] = [];
  let cursor = 0;
  for (const character of output) {
    if (character === "\b") cursor--;
    else cells[cursor++] = character;
  }
  return { row: cells.join("").trimEnd(), cursor };
}

Deno.test("SecretInputIndicator: each draw replaces the last and leaves the cursor after the text", () => {
  const indicator = new SecretInputIndicator();
  let output = indicator.draw();
  const assertShown = () => {
    const { row, cursor } = screenAfter(output);
    assertEquals(row, indicator.text);
    assertEquals(cursor, indicator.text.length);
  };
  assertShown();
  for (
    const change of [
      () => indicator.edited(false),
      () => indicator.tick(),
      () => indicator.edited(true),
      () => indicator.edited(false),
    ]
  ) {
    change();
    output += indicator.draw();
    assertShown();
  }
});

Deno.test("SecretInputIndicator: the mark stops turning after input stops", () => {
  const indicator = new SecretInputIndicator();
  indicator.edited(false);
  const turns = Array.from({ length: 10 }, () => indicator.tick());
  assertEquals(turns.lastIndexOf(true), turns.indexOf(false) - 1);
  assertEquals(turns.at(-1), false);
  indicator.edited(false);
  assertEquals(indicator.tick(), true);
});

Deno.test("SecretInputIndicator: deleting everything shows empty again", () => {
  const indicator = new SecretInputIndicator();
  indicator.edited(false);
  assertStringIncludes(indicator.text, "input received");
  assertEquals(indicator.edited(true), true);
  assertStringIncludes(indicator.text, "[empty]");
  assertEquals(indicator.tick(), false);
});

Deno.test("indicatorSeparator: an indicator that would wrap starts its own line", () => {
  assertEquals(indicatorSeparator("Value: ", 80), "");
  assertEquals(indicatorSeparator("x".repeat(70), 80), "\n");
  assertEquals(indicatorSeparator("x".repeat(80 - INDICATOR_WIDTH), 80), "\n");
});
