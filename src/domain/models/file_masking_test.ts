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
import { SecretRedactor } from "../secrets/secret_redactor.ts";
import { type FileMaskingOutcome, maskFile } from "./file_masking.ts";

const encoder = new TextEncoder();
const LARGE = { whole: 0, held: 1 << 20 };

function redactorOf(...secrets: string[]): SecretRedactor {
  const redactor = new SecretRedactor();
  for (const secret of secrets) redactor.addSecret(secret);
  return redactor;
}

/** what is stored; the source's own bytes when no sink was opened */
async function mask(
  content: string | Uint8Array,
  redactor: SecretRedactor,
  { limits, step = 7 }: { limits?: typeof LARGE; step?: number } = {},
): Promise<{ text: string; bytes: Uint8Array; outcome: FileMaskingOutcome }> {
  const bytes = typeof content === "string" ? encoder.encode(content) : content;
  const written: number[] = [];
  let opened = 0;
  const outcome = await maskFile(
    {
      size: bytes.length,
      *pieces() {
        for (let at = 0; at < bytes.length; at += step) {
          yield bytes.subarray(at, at + step);
        }
      },
    },
    redactor,
    () => {
      opened++;
      return Promise.resolve({
        write: (piece) => {
          for (const byte of piece) written.push(byte);
        },
      });
    },
    limits,
  );
  const same = outcome === "clean" || outcome === "binary";
  assertEquals(opened, same ? 0 : 1);
  const stored = same ? bytes : new Uint8Array(written);
  return { bytes: stored, text: new TextDecoder().decode(stored), outcome };
}

Deno.test("maskFile: masks text, whole and in pieces alike", async () => {
  const redactor = redactorOf("hunter2-é", "line one\nline two");
  const text = "\ufeffé before hunter2-é\n  line one\n  line two\nafter é";
  for (const limits of [undefined, LARGE]) {
    for (const step of [1, 2, 3, 1000]) {
      const { text: masked, bytes, outcome } = await mask(text, redactor, {
        ...{ limits, step },
      });
      assertEquals(masked, "é before ***\n  ***\nafter é");
      assertEquals([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
      assertEquals(outcome, "masked");
    }
  }
});

Deno.test("maskFile: a file without a secret opens no sink", async () => {
  for (const limits of [undefined, LARGE]) {
    for (const text of ["", "nothing here", '{"a": [1, true]}', "hunter"]) {
      const { outcome } = await mask(text, redactorOf("hunter2"), { limits });
      assertEquals(outcome, "clean");
    }
  }
});

Deno.test("maskFile: holding back too much masks the rest and says so", async () => {
  const redactor = redactorOf("line one\nline two");
  const { text, outcome } = await mask(
    `kept line one\n${" ".repeat(500)}x and more`,
    redactor,
    { limits: { whole: 0, held: 100 } },
  );
  assertEquals([text, outcome], ["kept ***", "cut short"]);
});

Deno.test("maskFile: a large JSON file is masked as text, and says so", async () => {
  const redactor = redactorOf("5432");
  for (const text of ['{"pin": 5432}', " \n [5432]", "\ufeff[5432]"]) {
    const { outcome } = await mask(text, redactor, { limits: LARGE, step: 1 });
    assertEquals(outcome, "json may break");
  }
  const { text } = await mask('{"pin": 5432}', redactor, { limits: LARGE });
  assertEquals(text, '{"pin": ***}');
});

Deno.test("maskFile: a binary file is left, and says when it holds a secret", async () => {
  const redactor = redactorOf("sevenxx", "eight-xx", "pässwörd-1");
  const outcome = async (bytes: Uint8Array) =>
    (await mask(bytes, redactor)).outcome;
  const zero = (text: string) =>
    new Uint8Array([0, 1, ...encoder.encode(text), 2]);
  assertEquals(await outcome(zero("sevenxx")), "clean");
  assertEquals(await outcome(zero("eight-xx")), "binary");
  assertEquals(await outcome(zero("pässwörd-1")), "binary");
  const invalid = new Uint8Array([0xff, ...encoder.encode("eight-xx")]);
  assertEquals(await outcome(invalid), "binary");
  const cut = new Uint8Array([...encoder.encode("eight-xx"), 0xc3]);
  assertEquals(await outcome(cut), "binary");
  const utf16 = new Uint8Array(
    [..."an eight-xx"].flatMap((one) => [one.charCodeAt(0), 0]),
  );
  assertEquals(await outcome(utf16), "binary");
});

const JSON_CASES: [string, string[], string, string][] = [
  ["a number", ["5432"], '{ "pin":5432 }', '{ "pin":"***" }'],
  ["a number in another", ["5432"], "[154320, 5432.5]", "[154320, 5432.5]"],
  ["a number spelled otherwise", ["100"], "[1e2, 1e3]", '["***", 1e3]'],
  ["true", ["true"], '[true, "true"]', '["***", "***"]'],
  ["null and false", ["null", "false"], "[null, false]", '["***", "***"]'],
  ["a string", ["hunter2"], '{"a": "x hunter2"}', '{"a": "x ***"}'],
  ["an escaped string", ['a"b\nc'], '["a\\u0022b\\nc", 1]', '["***", 1]'],
  ["a key", ["hunter2"], '{"hunter2": 1.0}', '{"***": 1.0}'],
  [
    "an object",
    ['{"a":1}'],
    '{"x": { "a" : 1 }, "y": 2}',
    '{"x": "***", "y": 2}',
  ],
  ["an object kept with layout", ['{ "a": 1 }'], '[{"a":1}, 2]', '["***", 2]'],
  ["an array", ["[1,2]"], "[[1, 2], [1, 2, 3]]", '["***", [1, 2, 3]]'],
  ["the whole file", ['{"a":[1]}'], ' {"a": [1]}\n', ' "***"\n'],
];
for (const [name, secrets, text, expected] of JSON_CASES) {
  Deno.test(`maskFile: JSON stays JSON with ${name}`, async () => {
    const { text: masked } = await mask(text, redactorOf(...secrets));
    assertEquals(masked, expected);
    JSON.parse(masked);
  });
}

Deno.test("maskFile: a secret over several JSON values is hidden first", async () => {
  const { text } = await mask('{"a": 12, "b": 34}', redactorOf('12, "b": 34'));
  assertEquals(text, '{"a": ***}');
});

Deno.test("maskFile: what only looks like JSON is masked as text", async () => {
  const lines = await mask('{"a": 5432}\n{"a": 1}\n', redactorOf("5432"));
  assertEquals(lines.text, '{"a": ***}\n{"a": 1}\n');
  const deep = "[".repeat(200_000) + "5432";
  const { text } = await mask(deep, redactorOf("5432"), { step: 1 << 16 });
  assert(text.endsWith("[***"));
});

Deno.test("maskFile: a JSON string of many megabytes is masked", async () => {
  const long = "x\\n".repeat(4 << 20);
  const redactor = redactorOf("hunter2", '{"a":1}');
  const text = `{"a": "${long}hunter2", "b": [${"[".repeat(3000)}${
    "]".repeat(3000)
  }]}`;
  const masked = await maskedText(text, redactor);
  assert(masked === text.replace("hunter2", "***"));
});

async function maskedText(text: string, redactor: SecretRedactor) {
  const bytes = encoder.encode(text);
  let masked = text;
  await maskFile(
    { size: bytes.length, pieces: () => [bytes] },
    redactor,
    () =>
      Promise.resolve({
        write: (piece) => {
          masked = new TextDecoder().decode(piece);
        },
      }),
  );
  return masked;
}

Deno.test("maskFile: masked JSON always parses and never shows a string secret", async () => {
  const secret = 's3cret\n"é';
  await fc.assert(
    fc.asyncProperty(
      fc.jsonValue(),
      fc.string(),
      fc.string(),
      fc.boolean(),
      async (value, before, after, spaced) => {
        const whole = { value, held: `${before}${secret}${after}`, n: 98765 };
        const text = JSON.stringify(whole, null, spaced ? 2 : undefined);
        const masked = await maskedText(text, redactorOf(secret, "98765"));
        const parsed = JSON.parse(masked);
        assertEquals(parsed.n, "***");
        assert(!parsed.held.includes(secret));
      },
    ),
    { numRuns: 300 },
  );
});

Deno.test("maskFile: a byte-order mark stays wherever it is, also where a piece starts", async () => {
  const redactor = redactorOf("hunter2");
  const text = "a\ufeffhunter2\ufeff\ufeffb";
  const bytes = encoder.encode(text);
  for (const limits of [undefined, LARGE]) {
    for (let cut = 0; cut <= bytes.length; cut++) {
      const written: Uint8Array[] = [];
      await maskFile(
        {
          size: bytes.length,
          pieces: () => [bytes.subarray(0, cut), bytes.subarray(cut)],
        },
        redactor,
        () => Promise.resolve({ write: (piece) => void written.push(piece) }),
        limits,
      );
      const stored = new Uint8Array(
        await new Blob(written as BlobPart[]).arrayBuffer(),
      );
      assertEquals(stored, encoder.encode("a\ufeff***\ufeff\ufeffb"));
    }
  }
});

Deno.test("maskFile: a JSON file that is only a secret is masked, and says it is no longer JSON", async () => {
  for (const text of ["12345", '"12345"', "\ufeff12345"]) {
    const { outcome } = await mask(
      text,
      redactorOf(text.replace("\ufeff", "")),
    );
    assertEquals(outcome, "json may break");
  }
  const { text, outcome } = await mask('"12345"', redactorOf("12345"));
  assertEquals([text, outcome], ['"***"', "masked"]);
  const plain = await mask("key 12345", redactorOf("12345"));
  assertEquals(plain.outcome, "masked");
});
