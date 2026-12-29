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

import wrapAnsi from "wrap-ansi";
import { escapeControlCharactersInText } from "../../../domain/control_characters.ts";

const TAB_STOP = 4;

// a description may be a megabyte; the preview never builds more rows than this
export const PREVIEW_TEXT_MAX_ROWS = 500;

export interface PreviewTextRows {
  rows: string[];
  /** rows stopped short of the text; the caller adds a row saying so */
  truncated: boolean;
}

function expandTabs(line: string): string {
  if (!line.includes("\t")) return line;
  let out = "";
  let column = 0;
  for (const ch of line) {
    if (ch === "\t") {
      const pad = TAB_STOP - (column % TAB_STOP);
      out += " ".repeat(pad);
      column += pad;
    } else {
      out += ch;
      column += 1;
    }
  }
  return out;
}

/** untrusted text as lines: newlines split, tabs expand, other controls are escaped */
export function previewTextLines(text: string): string[] {
  return escapeControlCharactersInText(text).split("\n").map(expandTabs);
}

// an indent too deep to leave a readable column is wrapped as ordinary text
const MIN_HANGING_COLUMNS = 10;

/** continuation rows hang under the line's indent rather than starting at the space they broke on */
function wrapLine(line: string, width: number): string[] {
  if (line.trim() === "") return [""];
  const indent = /^ */.exec(line)?.[0] ?? "";
  const hang = width - indent.length >= MIN_HANGING_COLUMNS ? indent : "";
  return wrapAnsi(line.slice(hang.length), width - hang.length, {
    hard: true,
  }).split("\n").map((row) => hang + row);
}

/**
 * one entry per screen row at width, so a pane can count and slice rows;
 * escaping runs first, so the wrapper never sees a live escape sequence
 */
export function previewTextRows(
  text: string,
  width: number,
  maxRows = PREVIEW_TEXT_MAX_ROWS,
): PreviewTextRows {
  const limit = Math.max(2, maxRows);
  const rows: string[] = [];
  // the last row gives way to the caller's truncation note
  const cut = (): PreviewTextRows => ({
    rows: rows.length === limit ? rows.slice(0, -1) : rows,
    truncated: true,
  });
  for (const line of previewTextLines(text)) {
    // wrapping cost grows with the line, so only what can fill the rows left is wrapped
    let room = (limit - rows.length + 1) * width;
    const clipped = line.length > room;
    if (clipped && /[\uD800-\uDBFF]/.test(line[room - 1])) room -= 1;
    for (const row of wrapLine(clipped ? line.slice(0, room) : line, width)) {
      if (rows.length === limit) return cut();
      rows.push(row);
    }
    if (clipped) return cut();
  }
  return { rows, truncated: false };
}

/** untrusted text for scrollback, each line indented under the summary above it */
export function indentedTextLines(text: string, indent = "  "): string[] {
  return previewTextLines(text).map((line) => line === "" ? "" : indent + line);
}
