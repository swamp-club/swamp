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
import fc from "fast-check";
import { SecretLine, type SecretLineStatus } from "./secret_line.ts";

const BACKSPACE = "\x7f";

function type(line: SecretLine, text: string): SecretLineStatus[] {
  return [...text].map((character) => line.push(character));
}

function typed(text: string): string {
  const line = new SecretLine();
  type(line, text);
  return line.value;
}

Deno.test("SecretLine: keeps typed characters, tabs included", () => {
  assertEquals(typed("abc 1\t2"), "abc 1\t2");
});

Deno.test("SecretLine: backspace removes a whole character", () => {
  assertEquals(typed(`ab${BACKSPACE}`), "a");
  assertEquals(typed(`caf\u00e9${BACKSPACE}`), "caf");
  assertEquals(typed(`ok\u{1f511}${BACKSPACE}`), "ok");
  assertEquals(typed("ab\x08"), "a");
});

Deno.test("SecretLine: backspace on an empty line changes nothing", () => {
  const line = new SecretLine();
  assertEquals(type(line, BACKSPACE), ["unchanged"]);
  assertEquals(type(line, `a${BACKSPACE}`), ["edited", "edited"]);
  assertEquals(line.isEmpty, true);
});

Deno.test("SecretLine: arrow, function and delete keys are not stored", () => {
  assertEquals(typed("a\x1b[Db\x1b[3~c\x1bOPd\x1b[1;5Ce"), "abcde");
});

Deno.test("SecretLine: bracketed paste markers are dropped and the paste kept", () => {
  assertEquals(typed("\x1b[200~token\x1b[201~"), "token");
});

Deno.test("SecretLine: control characters leave the line unchanged", () => {
  const line = new SecretLine();
  assertEquals(type(line, "\x16\x04\x00\x1b"), Array(4).fill("unchanged"));
  assertEquals(line.isEmpty, true);
});

Deno.test("SecretLine: a character after a lone Escape is kept", () => {
  assertEquals(typed("\x1bx"), "x");
});

Deno.test("SecretLine: a character that cannot belong to a sequence ends it", () => {
  assertEquals(typed("\x1b[\u00e9x"), "\u00e9x");
});

Deno.test("SecretLine: Enter and Ctrl-C work inside an escape sequence", () => {
  for (const prefix of ["", "\x1b", "\x1b[", "\x1bO"]) {
    assertEquals(type(new SecretLine(), `${prefix}\r`).at(-1), "submitted");
    assertEquals(type(new SecretLine(), `${prefix}\n`).at(-1), "submitted");
    assertEquals(type(new SecretLine(), `${prefix}\x03`).at(-1), "cancelled");
  }
});

Deno.test("SecretLine: pasted text stops at its first line break", () => {
  const line = new SecretLine();
  assertEquals(line.push("first\r\nsecond"), "submitted");
  assertEquals(line.value, "first");
});

Deno.test("SecretLine: matches a list of characters under random edits", () => {
  const printable = fc.fullUnicode().filter((c) => !/\p{C}/u.test(c));
  const key = fc.oneof(
    { weight: 3, arbitrary: printable },
    { weight: 1, arbitrary: fc.constant(BACKSPACE) },
  );
  fc.assert(
    fc.property(fc.array(key, { maxLength: 60 }), (keys) => {
      const line = new SecretLine();
      const model: string[] = [];
      for (const k of keys) {
        type(line, k);
        if (k === BACKSPACE) model.pop();
        else model.push(k);
        assertEquals(line.isEmpty, model.length === 0);
      }
      assertEquals(line.value, model.join(""));
    }),
  );
});
