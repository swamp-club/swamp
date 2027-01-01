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

/**
 * one definition of the characters a terminal interprets instead of printing,
 * shared by name validation and shell-word quoting so their ranges cannot drift
 */
export const CONTROL_CHARACTER_CLASS = "\\x00-\\x1f\\x7f-\\x9f";

const CONTROL_CHARACTER = new RegExp(`[${CONTROL_CHARACTER_CLASS}]`);
const EVERY_CONTROL_CHARACTER = new RegExp(`[${CONTROL_CHARACTER_CLASS}]`, "g");

export function hasControlCharacter(value: string): boolean {
  return CONTROL_CHARACTER.test(value);
}

export function mapControlCharacters(
  value: string,
  replacement: (character: string) => string,
): string {
  return value.replace(EVERY_CONTROL_CHARACTER, replacement);
}

/**
 * author-controlled text is escaped as visible \xNN so it can be printed
 * without driving the terminal
 */
export function escapeControlCharacters(value: string): string {
  return mapControlCharacters(value, escapeControlCharacter);
}

export function escapeControlCharactersInMessage(value: string): string {
  return mapControlCharacters(
    value,
    (c) => c === "\n" ? c : escapeControlCharacter(c),
  );
}

/**
 * remote text printed across lines keeps newline and tab, as the LogTape
 * formatter does; CRLF and lone CR become newline so form-typed text does not
 * end every line with a visible \x0d
 */
export function escapeControlCharactersInText(value: string): string {
  return mapControlCharacters(
    value.replace(/\r\n?/g, "\n"),
    (c) => c === "\n" || c === "\t" ? c : escapeControlCharacter(c),
  );
}

// controls, and what prints nothing, reorders text or ends a line
const EVERY_HIDDEN_CHARACTER =
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

/** for text that a person approves: whatever they can't see is shown escaped */
export function escapeHiddenCharacters(value: string): string {
  return value.replace(EVERY_HIDDEN_CHARACTER, escapeHiddenCharacter);
}

/** the same for text across lines, where newline and tab stay */
export function escapeHiddenCharactersInText(value: string): string {
  return value.replace(
    EVERY_HIDDEN_CHARACTER,
    (c) => c === "\n" || c === "\t" ? c : escapeHiddenCharacter(c),
  );
}

function escapeHiddenCharacter(character: string): string {
  const code = character.codePointAt(0) ?? 0;
  return code <= 0xff
    ? escapeControlCharacter(character)
    : `\\u{${code.toString(16)}}`;
}

// whole CSI and string sequences, then two-byte escapes and lone controls
const NOT_TEXT = new RegExp(
  "(?:\\x1b\\[|\\x9b)[0-?]*[ -/]*[@-~]" +
    "|(?:\\x1b[\\]PX^_]|[\\x90\\x98\\x9d-\\x9f])[^\\x07\\x1b\\x9c]*(?:\\x07|\\x1b\\\\|\\x9c)?" +
    `|\\x1b[ -/]*[0-~]|[${CONTROL_CHARACTER_CLASS}]`,
  "g",
);

function hasText(segment: string): boolean {
  return segment.replace(NOT_TEXT, "").trim() !== "";
}

/** a line's last redraw that holds text, so what a tool prints to tidy up never hides it */
export function lastRedraw(value: string): string {
  return value.split("\n").map((line) => {
    const segments = line.split("\r");
    return segments.findLast(hasText) ??
      segments.findLast((segment) => segment !== "") ?? "";
  }).join("\n");
}

// deno-lint-ignore no-control-regex
const SGR_SEQUENCE = /\x1b\[([0-9;:]*)m/;
const SGR_RESET = "\x1b[0m";

// blink and conceal
const DROPPED_SGR = new Set([5, 6, 8]);

// how many parameters follow 38, 48 or 58, whose values are not codes themselves
const EXTENDED_COLOR_LENGTH: Record<string, number> = { "5": 2, "2": 4 };

function keptSgr(parameters: string): string {
  const codes = parameters.split(";");
  const kept: string[] = [];
  for (let i = 0; i < codes.length; i++) {
    const code = Number(codes[i].split(":")[0]);
    if (code === 38 || code === 48 || code === 58) {
      const more = codes[i].includes(":")
        ? 0
        : EXTENDED_COLOR_LENGTH[codes[i + 1]] ?? 0;
      // a terminal that does not know 58, or the mode, may read the values as codes
      const known = more > 0 || codes[i].includes(":");
      if (code !== 58 && known) {
        kept.push(codes.slice(i, i + more + 1).join(";"));
      }
      i += more;
    } else if (!DROPPED_SGR.has(code)) {
      kept.push(codes[i]);
    }
  }
  return kept.length === 0 ? "" : `\x1b[${kept.join(";")}m`;
}

/**
 * for output of a process this machine ran: of its escape sequences only colour
 * and style survive, when color is set, and never past the end of their line
 */
export function escapeControlCharactersKeepingColor(
  value: string,
  color: boolean,
): string {
  return value.replace(/\r\n?/g, "\n").split("\n").map((line) => {
    let colored = false;
    // the capture group puts each sequence's parameters at the odd indices
    const shown = line.split(SGR_SEQUENCE).map((part, i) => {
      if (i % 2 === 0) return escapeControlCharactersInText(part);
      const sgr = color ? keptSgr(part) : "";
      if (sgr !== "") colored = true;
      return sgr;
    }).join("");
    return colored ? shown + SGR_RESET : shown;
  }).join("\n");
}

function escapeControlCharacter(character: string): string {
  return `\\x${character.charCodeAt(0).toString(16).padStart(2, "0")}`;
}
