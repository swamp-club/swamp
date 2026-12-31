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
import { SecretBagRegistry } from "../vaults/secret_bag_registry.ts";
import { SecretRedactor } from "./secret_redactor.ts";

const NO_LIMIT = Number.MAX_SAFE_INTEGER;

function maskerOf(secrets: string[]): SecretRedactor {
  const redactor = new SecretRedactor();
  for (const secret of secrets) redactor.addSecret(secret);
  return redactor;
}

function inPieces(redactor: SecretRedactor, pieces: string[]): string {
  const masker = redactor.storedPieces(NO_LIMIT);
  const text = pieces.map((piece) => masker.push(piece)).join("") +
    masker.end();
  // a secret that is itself *** is found, and leaves the text as it was
  assert(masker.found || text === pieces.join(""));
  return text;
}

function cutAt(text: string, places: number[]): string[] {
  const sorted = [...new Set(places)].sort((a, b) => a - b);
  return [0, ...sorted].map((at, i) => text.slice(at, sorted[i]));
}

const KEY = "-----BEGIN PRIVATE KEY-----\n" +
  "bWFkZSB1cCwgbm90IGEga2V5\n  YW5vdGhlciBsaW5l\n-----END PRIVATE KEY-----\n";
const escaped = (text: string) => JSON.stringify(text).slice(1, -1);
const SPELLINGS = {
  "as it is": KEY,
  "indented": KEY.replaceAll("\n", "\n\t    "),
  "escaped": escaped(KEY),
  "escaped twice": escaped(escaped(KEY)),
  "with \\u000a": KEY.replaceAll("\n", "\\u000a"),
  "with \\x0A": KEY.replaceAll("\n", "\\\\x0A"),
};

for (const [name, spelling] of Object.entries(SPELLINGS)) {
  Deno.test(`PieceMasker: finds a private key ${name}, cut at every point`, () => {
    const redactor = maskerOf([KEY]);
    const text = `--- before ${spelling}after ----`;
    const whole = redactor.redactStored(text);
    assert(whole.includes("***") && !whole.includes("BEGIN"), whole);
    for (let first = 0; first <= text.length; first++) {
      assertEquals(inPieces(redactor, cutAt(text, [first])), whole);
      assertEquals(
        inPieces(redactor, cutAt(text, [first, first + 1, first + 7])),
        whole,
      );
    }
    assertEquals(inPieces(redactor, [...text]), whole);
  });
}

Deno.test("PieceMasker: masks random text in pieces as the redactor masks it whole", () => {
  const character = fc.constantFrom(
    ...["a", "b", "\\", '"', "'", "$", "\n", "\r", "\t", " ", "n", "t", "u"],
    ...["0", "x", "\u001b", "\ud83d", "\ude00", "*", "_"],
  );
  const word = fc.array(character, { minLength: 3, maxLength: 8 })
    .map((all) => all.join(""));
  const spelled = (secret: string) =>
    fc.constantFrom(
      ...[secret, escaped(secret), escaped(escaped(secret))],
      ...[Deno.inspect(secret), secret.replaceAll("\n", "\n  ")],
      secret.slice(0, -1),
    );
  const sample = fc.array(word, { minLength: 1, maxLength: 4 }).chain((
    secrets,
  ) =>
    fc.record({
      secrets: fc.constant(secrets),
      text: fc.array(
        fc.oneof(word, ...secrets.map(spelled)),
        { maxLength: 8 },
      ).map((all) => all.join("")),
      cuts: fc.array(fc.nat(120), { maxLength: 8 }),
    })
  );
  let masked = 0;
  fc.assert(
    fc.property(sample, ({ secrets, text, cuts }) => {
      const redactor = maskerOf(secrets);
      const whole = redactor.redactStored(text);
      if (whole !== text) masked++;
      assertEquals(inPieces(redactor, cutAt(text, cuts)), whole);
      assertEquals(inPieces(redactor, [...text]), whole);
    }),
    { numRuns: 20_000 },
  );
  assert(masked > 5_000, `only ${masked} samples held a secret`);
});

Deno.test("PieceMasker: masks a placeholder for a secret, cut at every point", () => {
  const registry = new SecretBagRegistry();
  const sentinel = `__SWAMP_VSEC_${"0123456789abcdef".repeat(2)}_12__`;
  registry.register({ sentinel, value: "made-up", dataOrigin: false });
  const redactor = new SecretRedactor();
  redactor.maskSentinelsOf(registry);
  // the secret is a piece of the placeholder, which goes first
  redactor.addSecret("SWAMP");
  const other = sentinel.replace(/[0-9a-f]{32}/, "0".repeat(32));
  const text = `_ __SWAMP ${sentinel}${sentinel} ${other} __`;
  const whole = redactor.redactStored(text);
  assert(whole.includes("******") && !whole.includes(sentinel), whole);
  for (let at = 0; at <= text.length; at++) {
    assertEquals(inPieces(redactor, cutAt(text, [at])), whole);
  }
  assertEquals(inPieces(redactor, [...text]), whole);
});

Deno.test("PieceMasker: past the limit everything from the possible start is one mask", () => {
  const redactor = maskerOf(["first\nsecond"]);
  const masker = redactor.storedPieces(100);
  let text = masker.push("kept, first\n");
  for (let i = 0; i < 20; i++) text += masker.push(" ".repeat(10));
  text += masker.push("second, and more") + masker.end();
  assertEquals(text, "kept, ***");
  assertEquals([masker.found, masker.cutShort], [true, true]);
});

Deno.test("PieceMasker: holds back no more than a secret may begin in", () => {
  const masker = maskerOf(["made-up-secret"]).storedPieces(NO_LIMIT);
  assertEquals(
    masker.push("a long line that ends in made-up"),
    "a long line that ends in ",
  );
  assertEquals(masker.push(" things"), "made-up things");
  assertEquals([masker.found, masker.cutShort], [false, false]);
});
