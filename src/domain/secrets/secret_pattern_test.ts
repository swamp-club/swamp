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
import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import fc from "fast-check";
import { SecretPattern, unescapedOnce } from "./secret_pattern.ts";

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

/** text that counts the characters read from it one by one or by indexOf */
function counted(value: string): { text: string; read: () => number } {
  let read = 0;
  const indexOf = (search: string, from = 0): number => {
    const at = value.indexOf(search, from);
    read += (at === -1 ? value.length : at + search.length) - from;
    return at;
  };
  const text = new Proxy(new String(value), {
    get(target, name) {
      if (name === "indexOf") return indexOf;
      if (typeof name === "string" && /^\d+$/.test(name)) read++;
      const member = Reflect.get(target, name, target);
      return typeof member === "function" ? member.bind(target) : member;
    },
  });
  return { text: text as unknown as string, read: () => read };
}

Deno.test("SecretPattern: reads the text once for each way a match may open, however many matches there are", () => {
  const run = "\\".repeat(200);
  for (
    const [secret, line] of [
      ["$ecret", "$ecret ok\n"],
      ["\nKq", "\nKq ok"],
      ["\\Kq", "\\Kq ok\n"],
      ["\ud83dKq", "\ud83dKq ok\n"],
      ['"Kq', "$ no match\n"],
      ['"Kq', `${run}x`],
      ["\\\\Kq", `${run}"`],
      ["\nKq", `${run}\n`],
    ]
  ) {
    const { text, read } = counted(line.repeat(100));
    new SecretPattern(secret).replaceIn(text, "***");
    // at most three openings, each found again, then the match itself
    assert(read() <= 10 * text.length, `${JSON.stringify(secret)}: ${read()}`);
  }
});

Deno.test("SecretPattern: an indent added before an escaped or raw line keeps no part of the secret readable", () => {
  for (const secret of ["Kq1\nKq2\nKq3", "Kq1\n  Kq2\n\tKq3", 'Kq"\n\t Kq2']) {
    const nested = Deno.inspect({
      err: new AggregateError([new Error(secret)]),
    }, { colors: false });
    for (const text of [nested, json(nested), json(json(nested))]) {
      const masked = new SecretPattern(secret).replaceIn(text, "***");
      assertEquals(masked.includes("Kq"), false, masked);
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
