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
import { assertEquals, assertStrictEquals } from "@std/assert";
import { maskedField } from "./masked_field.ts";
import { SecretPattern } from "./secret_pattern.ts";

const nested = (value: string, depth: number) => {
  let text = value;
  for (let i = 0; i < depth; i++) text = JSON.stringify({ s: text, n: 1 });
  return text;
};
const mask = (text: string, secret: string) =>
  maskedField(text, new SecretPattern(secret).replaceIn(text, "***"));

/** the innermost text, read back through every level */
function innermost(text: string, depth: number): string {
  let value = text;
  for (let i = 0; i < depth; i++) value = JSON.parse(value).s;
  return value;
}

Deno.test("maskedField: a secret ending in a backslash before a quote never leaves JSON that does not parse", () => {
  for (let depth = 1; depth <= 5; depth++) {
    assertEquals(mask(nested('Kq9\\"x', depth), "Kq9\\"), "***");
    assertEquals(
      innermost(mask(nested("Kq9\\ x", depth), "Kq9\\"), depth),
      "*** x",
    );
  }
});

Deno.test("maskedField: a secret that starts with an escape's letter never leaves JSON that does not parse", () => {
  for (
    const [secret, before] of [
      ["nKq9", "\n"],
      ["tKq9", "\t"],
      ["rKq9", "\r"],
      ["u0001Kq9", "\\"],
    ]
  ) {
    for (let depth = 1; depth <= 5; depth++) {
      const value = before === "\\" ? "\x01Kq9" : `${before.slice(0, 1)}Kq9`;
      assertEquals(mask(nested(value, depth), secret), "***", secret);
      const plain = innermost(mask(nested(`x${secret}`, depth), secret), depth);
      assertEquals(plain, "x***");
    }
  }
});

Deno.test("maskedField: a number masked inside JSON text hides the field, and one inside a string does not", () => {
  for (
    const text of [
      '{"port":5432,"on":true}',
      "[15432, 1]",
      JSON.stringify({ s: '{"port":5432}' }),
    ]
  ) assertEquals(mask(text, "5432"), "***");
  assertEquals(mask('{"port":"5432"}', "5432"), '{"port":"***"}');
  assertEquals(mask("port 15432", "5432"), "port 1***");
});

Deno.test("maskedField: two names that would become one hide the field", () => {
  assertEquals(mask('{"Kq9":1,"***":2}', "Kq9"), "***");
});

Deno.test("maskedField: text that held no JSON keeps its mask, and unmasked text is returned as it is", () => {
  assertEquals(mask('say "Kq9" \\n', "Kq9"), 'say "***" \\n');
  const text = '{"broken": ';
  assertStrictEquals(maskedField(text, text), text);
});

Deno.test("maskedField: JSON nested too deep to check hides the field", () => {
  const deep = "[".repeat(5_000) + '"Kq9"' + "]".repeat(5_000);
  const shown = mask(deep, "Kq9");
  assertEquals(shown.includes("Kq9"), false);
});
