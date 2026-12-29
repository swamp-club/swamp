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
import fc from "fast-check";
import {
  CONTROL_CHARACTER_CLASS,
  escapeControlCharacters,
  escapeControlCharactersInMessage,
  escapeControlCharactersInText,
  escapeControlCharactersKeepingColor,
  hasControlCharacter,
  lastRedraw,
} from "./control_characters.ts";

Deno.test("hasControlCharacter: true for C0, DEL and C1 characters", () => {
  for (
    const c of [
      "\u001b",
      "\u0007",
      "\u0000",
      "\t",
      "\n",
      "\r",
      "\u007f",
      "\u0080",
      "\u009b",
      "\u009f",
    ]
  ) {
    assertEquals(hasControlCharacter(`a${c}b`), true, JSON.stringify(c));
  }
});

Deno.test("hasControlCharacter: false for printable text, space and Unicode", () => {
  for (
    const s of [
      "verify build",
      "déploiement ✓",
      "read-${{ self.plate }}",
      "",
      " ",
      String.fromCharCode(0xa0),
      String.fromCharCode(0x2028),
    ]
  ) {
    assertEquals(hasControlCharacter(s), false, JSON.stringify(s));
  }
});

Deno.test("escapeControlCharacters: rewrites each control character as a hex escape", () => {
  assertEquals(
    escapeControlCharacters("deploy\u001b]0;x\u0007"),
    "deploy\\x1b]0;x\\x07",
  );
  assertEquals(escapeControlCharacters("a\tb\nc"), "a\\x09b\\x0ac");
  assertEquals(
    escapeControlCharacters("\u0000\u007f\u009b"),
    "\\x00\\x7f\\x9b",
  );
});

Deno.test("escapeControlCharacters: leaves text without control characters unchanged", () => {
  for (
    const s of ["verify build", "déploiement ✓", "a\\x1b already escaped", ""]
  ) {
    assertEquals(escapeControlCharacters(s), s);
  }
});

Deno.test("CONTROL_CHARACTER_CLASS: builds a character class covering C0, DEL and C1 only", () => {
  const re = new RegExp(`^[${CONTROL_CHARACTER_CLASS}]$`);
  for (let code = 0; code < 0x100; code++) {
    const expected = code < 0x20 || (code >= 0x7f && code <= 0x9f);
    assertEquals(
      re.test(String.fromCharCode(code)),
      expected,
      `U+${code.toString(16)}`,
    );
  }
});

Deno.test("escapeControlCharactersInMessage: keeps line feeds and escapes every other control character", () => {
  assertEquals(
    escapeControlCharactersInMessage("a\n\u001b[2Jb\rc"),
    "a\n\\x1b[2Jb\\x0dc",
  );
});

Deno.test("escapeControlCharactersInText: keeps newline and tab and escapes every other control character", () => {
  assertEquals(
    escapeControlCharactersInText("a\n\tb\u001b[2J\u0007\u007f\u009bc"),
    "a\n\tb\\x1b[2J\\x07\\x7f\\x9bc",
  );
});

Deno.test("escapeControlCharactersInText: turns CRLF and a lone CR into a newline", () => {
  assertEquals(
    escapeControlCharactersInText("one\r\ntwo\rthree\n"),
    "one\ntwo\nthree\n",
  );
});

Deno.test("escapeControlCharactersInText: output holds no control character but newline and tab", () => {
  fc.assert(
    fc.property(fc.string({ unit: "binary" }), (value) => {
      const escaped = escapeControlCharactersInText(value);
      assert(!hasControlCharacter(escaped.replace(/[\n\t]/g, "")));
    }),
  );
});

Deno.test("lastRedraw: keeps the last redraw of each line", () => {
  assertEquals(lastRedraw("10%\r20%\r30%"), "30%");
  assertEquals(lastRedraw("10%\r20%\r"), "20%");
  assertEquals(lastRedraw("a\r\nb\r\n"), "a\nb\n");
  assertEquals(lastRedraw("plain"), "plain");
  for (
    const tail of [
      "\x1b[0m",
      " ",
      "\x1b[K",
      "\x1b[0m \r",
      "\x1b[?25h",
      "\x1b[?2004l",
      "\x1b[1G",
      "\x07",
      "\x1b]0;t\x07",
      "\x1b]8;;u\x1b\\",
      "\x1b(B",
      "\x1b7",
      "\x9b2K",
      "\x9d0;t\x9c",
    ]
  ) {
    assertEquals(lastRedraw(`disk full\r${tail}`), "disk full");
  }
  assertEquals(lastRedraw("\r \r"), " ");
});

Deno.test("escapeControlCharactersKeepingColor: keeps colour within its own line and escapes the rest", () => {
  const keep = (v: string) => escapeControlCharactersKeepingColor(v, true);
  assertEquals(
    keep("\x1b[31mred\nnext\x1b]0;t\x07\x1b[2J\x9b31m"),
    "\x1b[31mred\x1b[0m\nnext\\x1b]0;t\\x07\\x1b[2J\\x9b31m",
  );
  assertEquals(keep("plain"), "plain");
  assertEquals(
    escapeControlCharactersKeepingColor("\x1b[31mred\x1b[0m\x07", false),
    "red\\x07",
  );
});

Deno.test("escapeControlCharactersKeepingColor: drops conceal and blink but not the 8 of an extended colour", () => {
  const keep = (v: string) => escapeControlCharactersKeepingColor(v, true);
  for (const hidden of ["8", "08", "5", "6", "8:1"]) {
    assertEquals(keep(`\x1b[${hidden}mx`), "x", hidden);
  }
  assertEquals(keep("\x1b[1;8;31mx"), "\x1b[1;31mx\x1b[0m");
  for (const color of ["38;5;8", "48;2;8;5;6", "38:5:8", "38;5;8;1"]) {
    assertEquals(keep(`\x1b[${color}mx`), `\x1b[${color}mx\x1b[0m`);
  }
  for (const underline of ["58;5;8", "58;2;8;5;6", "58:5:8"]) {
    assertEquals(keep(`\x1b[${underline}mx`), "x", underline);
  }
  assertEquals(keep("\x1b[38;8;38;5;8mx"), "\x1b[38;5;8mx\x1b[0m");
  assertEquals(keep("\x1b[48mx"), "x");
  assertEquals(keep("\x1b[38;5;8;8mx"), "\x1b[38;5;8mx\x1b[0m");
});

Deno.test("escapeControlCharactersKeepingColor: no control character but colour, newline and tab gets through", () => {
  const unit = fc.oneof(
    fc.constantFrom("\x1b", "[", "m", ";", ":", "8", "3", "\r", "\n", "\x9b"),
    fc.fullUnicode(),
  );
  fc.assert(
    fc.property(fc.string({ unit }), fc.boolean(), (value, color) => {
      const out = escapeControlCharactersKeepingColor(value, color);
      // deno-lint-ignore no-control-regex
      const rest = out.replace(/\x1b\[[0-9;:]*m/g, color ? "" : "\x1b");
      assert(!hasControlCharacter(rest.replace(/[\n\t]/g, "")));
      for (const line of out.split("\n")) {
        assert(!line.includes("\x1b") || line.endsWith("\x1b[0m"));
      }
    }),
  );
});

Deno.test("lastRedraw: no run of non-printing sequences after a carriage return hides the text before it", () => {
  const csi = fc.tuple(
    fc.constantFrom("\x1b[", "\x9b"),
    fc.stringOf(fc.constantFrom(..."0123456789;:<=>?")),
    fc.constantFrom(..."@ABCDGHJKPXhlmqsu~"),
  ).map((parts) => parts.join(""));
  const other = fc.constantFrom(
    "\x1b]0;t\x07",
    "\x1b]8;;u\x1b\\",
    "\x1bPq\x1b\\",
    "\x1b(B",
    "\x1b7",
    "\x1b=",
    "\x07",
    "\x08",
    "\x7f",
    "\r",
    " ",
  );
  fc.assert(
    fc.property(fc.array(fc.oneof(csi, other)), (tail) => {
      assertEquals(lastRedraw(`disk full\r${tail.join("")}`), "disk full");
    }),
    { numRuns: 1000 },
  );
});
