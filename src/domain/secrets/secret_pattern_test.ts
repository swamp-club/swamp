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
import fc from "fast-check";
import { SecretPattern, startsOf, unescapedOnce } from "./secret_pattern.ts";

const json = (text: string) => JSON.stringify({ s: text });
const inspected = (text: string) =>
  Deno.inspect({ s: text }, {
    colors: false,
    strAbbreviateSize: Infinity,
    breakLength: Infinity,
  });

/** a marker beside every awkward character, so any part left readable shows */
const arbSecret = fc.array(
  fc.constantFrom(
    '"',
    "\n",
    "\\",
    "'",
    "`",
    "$",
    "${x}",
    "\t",
    "\r\n",
    "\x01",
    "\x7f",
    "\ud83d",
    "\ud83d\ude00",
    "é",
    "\\n",
    '\\"',
    "\n\t ",
    "\\\\",
  ),
  { minLength: 1, maxLength: 8 },
).map((parts) => `Kq${parts.join("Kq")}Kq`);

Deno.test("SecretPattern: finds a secret whole however JSON and an inspector are nested around it", () => {
  fc.assert(
    fc.property(
      arbSecret,
      fc.array(fc.constantFrom(json, inspected), { maxLength: 6 }),
      (secret, wraps) => {
        const wrapped = (inner: string) =>
          wraps.reduce((text, wrap) => wrap(text), `pre ${inner} post`);
        const pattern = new SecretPattern(secret);
        const text = wrapped(secret);
        const masked = pattern.replaceIn(text, "***");
        assertEquals(pattern.occursIn(text), true, text);
        assertEquals(masked.includes("Kq"), false, text);
        assertEquals(masked.split("***").length, 2, masked);
      },
    ),
    { numRuns: 500 },
  );
});

Deno.test("SecretPattern: leaves text without the secret as it is", () => {
  const pattern = new SecretPattern('ab"c\\d\ne');
  for (
    const text of [
      "",
      'ab"c',
      "ab'c\\d\ne",
      'ab"cd\ne',
      'ab"c\\dne',
      'ab"c\\d\n',
      '\\\\\\"',
      JSON.stringify({ s: 'ab"c\\d e' }),
    ]
  ) {
    assertEquals(pattern.occursIn(text), false, text);
    assertStrictEquals(pattern.replaceIn(text, "***"), text);
  }
});

Deno.test("SecretPattern: replaces every occurrence, beside other backslashes and quotes", () => {
  const pattern = new SecretPattern('a"b');
  assertEquals(
    pattern.replaceIn('a"b \\a\\"b" a\\\\\\"b\\n', "***"),
    '*** \\***" ***\\n',
  );
});

Deno.test("SecretPattern: a line break may gain an indent, and keeps the secret's own", () => {
  const pattern = new SecretPattern("one\n  two\nthree");
  for (
    const text of [
      "one\n  two\nthree",
      "one\n      two\n    three",
      "one\n\t  two\n\tthree",
      "one\\n  two\\nthree",
    ]
  ) assertEquals(pattern.replaceIn(text, "***"), "***", text);
  assertEquals(pattern.occursIn("one\n two\nthree"), false);
  assertEquals(
    new SecretPattern("one\n ").replaceIn("one\n  \tx", "***"),
    "***\tx",
  );
});

Deno.test("SecretPattern: reads each way to spell a control character", () => {
  const pattern = new SecretPattern("a\nb");
  for (const text of ["a\\nb", "a\\x0ab", "a\\u000Ab", "a\\\\\\u000ab"]) {
    assertEquals(pattern.occursIn(text), true, text);
  }
  for (
    const text of ["anb", "a\\\nb", "a\\rb", "a\\x0bb", "a\\u000", "a\\x0"]
  ) {
    assertEquals(pattern.occursIn(text), false, text);
  }
});

Deno.test("SecretPattern: finds half of a surrogate pair once UTF-8 has replaced it", () => {
  for (const secret of ["\ud83dKq", "Kq\ude00", '\ude00"Kq']) {
    const written = new TextDecoder().decode(new TextEncoder().encode(secret));
    const pattern = new SecretPattern(secret);
    for (const text of [secret, written, json(secret), json(written)]) {
      assertEquals(pattern.replaceIn(text, "***").includes("Kq"), false, text);
    }
  }
});

Deno.test("startsOf: a match that may open with backslashes is tried once for each run of them", () => {
  const run = "\\".repeat(50);
  for (const char of ['"', "\n"]) {
    for (const least of [0, 2]) {
      const first = char === "\n"
        ? { kind: "control", least, char, indent: "", indentParts: [] } as const
        : { kind: "quoted", least, char } as const;
      assertEquals([...startsOf(first, `x${run}y${run}`, 0)], [1, 52]);
    }
  }
});

Deno.test("SecretPattern: a secret too long for a regular expression is found", () => {
  const secret = 'line "x"\n'.repeat(20_000);
  const text = json(json(secret));
  assertEquals(
    new SecretPattern(secret).replaceIn(text, "***"),
    json(json("***")),
  );
});

Deno.test("unescapedOnce: decodes one layer, and only the escapes JSON has", () => {
  assertEquals(unescapedOnce('a\\nb\\\\n\\u0041\\"\\/'), 'a\nb\\nA"/');
  assertEquals(unescapedOnce("C:\\dir \\x41 \\u00"), "C:\\dir \\x41 \\u00");
});
