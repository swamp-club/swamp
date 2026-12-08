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
  indentedTextLines,
  PREVIEW_TEXT_MAX_ROWS,
  previewTextLines,
  previewTextRows,
} from "./preview_text.ts";

Deno.test("previewTextLines: keeps line breaks, folds CR and CRLF, and escapes other controls", () => {
  assertEquals(
    previewTextLines("one\r\ntwo\rthree\nfour\x1b]0;x\x07"),
    ["one", "two", "three", "four\\x1b]0;x\\x07"],
  );
});

Deno.test("previewTextLines: expands tabs to the next 4-column stop", () => {
  assertEquals(previewTextLines("\tx\nab\tc\nabcd\te"), [
    "    x",
    "ab  c",
    "abcd    e",
  ]);
});

Deno.test("previewTextRows: wraps at width, breaks long words, and keeps blank and indented lines", () => {
  const { rows, truncated } = previewTextRows(
    "alpha beta gamma delta epsilon\n\n  indented\n" + "x".repeat(45),
    20,
  );
  assertEquals(truncated, false);
  for (const row of rows) assertEquals(row.length <= 20, true, row);
  assertEquals(rows.includes(""), true);
  assertEquals(rows.includes("  indented"), true);
  assertEquals(rows.slice(-3), ["x".repeat(20), "x".repeat(20), "x".repeat(5)]);
});

Deno.test("previewTextRows: an indent too deep for the width wraps as ordinary text", () => {
  assertEquals(previewTextRows("        deep words here", 12).rows, [
    "deep words",
    "here",
  ]);
});

Deno.test("previewTextRows: counts a wide character as two columns", () => {
  const { rows } = previewTextRows("漢".repeat(10), 10);
  assertEquals(rows, ["漢".repeat(5), "漢".repeat(5)]);
});

Deno.test("previewTextRows: an escape sequence is wrapped as the visible text it became", () => {
  const { rows } = previewTextRows("\x1b[31mred", 40);
  assertEquals(rows, ["\\x1b[31mred"]);
});

Deno.test("previewTextRows: empty text is one empty row", () => {
  assertEquals(previewTextRows("", 10), { rows: [""], truncated: false });
});

Deno.test("previewTextRows: text past the cap stops a row short, leaving room for the note", () => {
  const lines = Array.from(
    { length: PREVIEW_TEXT_MAX_ROWS * 4 },
    (_, i) => `l${i}`,
  );
  const cut = previewTextRows(lines.join("\n"), 40);
  assertEquals(cut.truncated, true);
  assertEquals(cut.rows.length, PREVIEW_TEXT_MAX_ROWS - 1);
  const exact = previewTextRows(
    lines.slice(0, PREVIEW_TEXT_MAX_ROWS).join("\n"),
    40,
  );
  assertEquals(exact.truncated, false);
  assertEquals(exact.rows.length, PREVIEW_TEXT_MAX_ROWS);
});

Deno.test("indentedTextLines: indents each line and leaves blank lines bare", () => {
  assertEquals(indentedTextLines("a\n\n\tb"), ["  a", "", "      b"]);
});

Deno.test("previewTextRows: continuation rows hang under the indent and never start with the space they broke on", () => {
  assertEquals(previewTextRows("  alpha beta gamma delta", 12).rows, [
    "  alpha beta",
    "  gamma",
    "  delta",
  ]);
  assertEquals(previewTextRows("one two three", 7).rows, ["one two", "three"]);
});

Deno.test("previewTextRows: a single line past the cap is cut before it is wrapped", () => {
  const { rows, truncated } = previewTextRows("word ".repeat(200_000), 20, 10);
  assertEquals(truncated, true);
  assertEquals(rows.length, 9);
});

Deno.test("previewTextRows: cutting a long line never splits a surrogate pair", () => {
  for (const width of [9, 10, 11]) {
    const { rows, truncated } = previewTextRows("😀".repeat(1000), width, 3);
    assertEquals(truncated, true);
    for (const row of rows) assertEquals(row.isWellFormed(), true, row);
  }
});
