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
import { join } from "@std/path";
import { streamLines, streamOutput } from "./process_executor.ts";
import { readLongText } from "../../domain/models/long_text_source.ts";
import { SecretRedactor } from "../../domain/secrets/secret_redactor.ts";

const text = (maxLength: number) =>
  fc.array(fc.constantFrom("a", "b", "\r", "\n"), { maxLength })
    .map((chars) => chars.join(""));

function chunkedStream(
  value: string,
  cuts: number[],
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const offsets = [...new Set(cuts.map((cut) => cut % (value.length + 1)))]
    .sort((a, b) => a - b);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      let start = 0;
      for (const offset of [...offsets, value.length]) {
        if (offset > start) {
          controller.enqueue(encoder.encode(value.slice(start, offset)));
        }
        start = Math.max(start, offset);
      }
      controller.close();
    },
  });
}

Deno.test("streamLines + SecretRedactor: a secret in CRLF-normalised output is always redacted", async () => {
  await fc.assert(
    fc.asyncProperty(
      text(8).filter((secret) => secret.includes("a")),
      text(4),
      text(4),
      fc.array(fc.nat(), { maxLength: 4 }),
      async (secret, before, after, cuts) => {
        fc.pre(secret.length >= 3);
        const redactor = new SecretRedactor();
        redactor.addSecret(secret);

        const captured = await streamLines(
          chunkedStream(before + secret + after, cuts),
          undefined,
          undefined,
          { normalizeCrlf: true },
        );
        const redacted = redactor.redact(captured);

        const normalised = secret.replace(/\r(?=\n|$)/g, "");
        assert(
          !redacted.includes(secret),
          `secret ${JSON.stringify(secret)} survived in ${
            JSON.stringify(redacted)
          }`,
        );
        if (normalised.length >= 3) {
          assert(
            !redacted.includes(normalised),
            `normalised secret ${JSON.stringify(normalised)} survived in ${
              JSON.stringify(redacted)
            }`,
          );
        }
      },
    ),
    { numRuns: 2000 },
  );
});

Deno.test("streamLines: normalizeCrlf output equals the LF form of the input", async () => {
  await fc.assert(
    fc.asyncProperty(
      text(16),
      fc.array(fc.nat(), { maxLength: 6 }),
      async (value, cuts) => {
        const withCrlf = await streamLines(
          chunkedStream(value, cuts),
          undefined,
          undefined,
          { normalizeCrlf: true },
        );
        const lfOnly = await streamLines(
          chunkedStream(value.replace(/\r\n/g, "\n"), cuts),
        );
        assert(
          withCrlf === lfOnly,
          `${JSON.stringify(value)}: ${JSON.stringify(withCrlf)} !== ${
            JSON.stringify(lfOnly)
          }`,
        );
      },
    ),
    { numRuns: 2000 },
  );
});

/**
 * reference collector that streamLines must match; one decode of all the bytes,
 * as Deno's streaming decoder drops a BOM that starts a later chunk
 */
async function referenceLines(
  pieces: readonly Uint8Array[],
  normalizeCrlf: boolean,
): Promise<{ text: string; lines: string[] }> {
  const bytes = new Uint8Array(
    pieces.reduce((length, piece) => length + piece.length, 0),
  );
  let offset = 0;
  for (const piece of pieces) {
    bytes.set(piece, offset);
    offset += piece.length;
  }
  const split = new TextDecoder().decode(bytes, { stream: true }).split("\n");
  const lines = split.slice(0, -1).map((line) =>
    normalizeCrlf && line.endsWith("\r") ? line.slice(0, -1) : line
  );
  const rest = split[split.length - 1];
  if (rest) lines.push(rest);
  return await Promise.resolve({ text: lines.join("\n"), lines });
}

function byteSplitStream(
  bytes: Uint8Array,
  cuts: number[],
): { stream: ReadableStream<Uint8Array>; pieces: Uint8Array[] } {
  const offsets = [...new Set(cuts.map((cut) => cut % (bytes.length + 1)))]
    .sort((a, b) => a - b);
  const pieces: Uint8Array[] = [];
  let start = 0;
  for (const offset of [...offsets, bytes.length]) {
    if (offset > start) pieces.push(bytes.slice(start, offset));
    start = offset;
  }
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const piece of pieces) controller.enqueue(piece);
      controller.close();
    },
  });
  return { stream, pieces };
}

Deno.test("streamLines: matches the re-splitting collector for any text cut at any byte, multi-byte characters included", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.constantFrom("a", "\r", "\n", "é", "€", "😀"), {
        maxLength: 60,
      }).map((chars) => chars.join("")),
      fc.array(fc.nat(), { maxLength: 12 }),
      fc.boolean(),
      async (value, cuts, normalizeCrlf) => {
        const bytes = new TextEncoder().encode(value);
        const { stream, pieces } = byteSplitStream(bytes, cuts);
        const seen: string[] = [];
        const text = await streamLines(
          stream,
          (line) => seen.push(line),
          undefined,
          { normalizeCrlf },
        );
        const expected = await referenceLines(pieces, normalizeCrlf);
        assert(
          text === expected.text,
          `text ${JSON.stringify(text)} != ${JSON.stringify(expected.text)}`,
        );
        assert(
          JSON.stringify(seen) === JSON.stringify(expected.lines),
          `lines ${JSON.stringify(seen)} != ${JSON.stringify(expected.lines)}`,
        );
      },
    ),
    { numRuns: 500 },
  );
});

/** one piece per read; the read at `abort.at` aborts and never settles */
function pulledStream(
  pieces: readonly Uint8Array[],
  abort?: { at: number; controller: AbortController },
): ReadableStream<Uint8Array> {
  let next = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (abort && next === abort.at) {
        abort.controller.abort();
        return new Promise<void>(() => {});
      }
      if (next >= pieces.length) {
        controller.close();
        return;
      }
      controller.enqueue(pieces[next++]);
    },
  }, { highWaterMark: 0 });
}

Deno.test("streamLines: returns what the line collector returns for any bytes in any reads, invalid UTF-8, CRLF and abort included", async () => {
  const byte = fc.oneof(
    fc.constantFrom(
      0x0a,
      0x0d,
      0x61,
      0xc3,
      0xa9,
      0xe2,
      0x82,
      0xac,
      0xf0,
      0x9f,
      0x98,
      0x80,
      0xef,
      0xbb,
      0xbf,
      0xff,
      0xed,
      0xa0,
    ),
    fc.integer({ min: 0, max: 255 }),
  );
  await fc.assert(
    fc.asyncProperty(
      fc.array(
        fc.array(byte, { maxLength: 12 }).map((bytes) =>
          Uint8Array.from(bytes)
        ),
        { maxLength: 10 },
      ),
      fc.boolean(),
      fc.boolean(),
      fc.option(fc.nat({ max: 10 }), { nil: undefined }),
      async (pieces, normalizeCrlf, withOnLine, abortAt) => {
        const controller = new AbortController();
        const abort = abortAt === undefined
          ? undefined
          : { at: Math.min(abortAt, pieces.length), controller };
        const seen: string[] = [];
        const text = await streamLines(
          pulledStream(pieces, abort),
          withOnLine ? (line) => seen.push(line) : undefined,
          abort ? controller.signal : undefined,
          { normalizeCrlf },
        );
        const expected = await referenceLines(
          abort ? pieces.slice(0, abort.at) : pieces,
          normalizeCrlf,
        );
        assert(
          text === expected.text,
          `text ${JSON.stringify(text)} != ${JSON.stringify(expected.text)}`,
        );
        if (withOnLine) {
          assert(
            JSON.stringify(seen) === JSON.stringify(expected.lines),
            `lines ${JSON.stringify(seen)} != ${
              JSON.stringify(expected.lines)
            }`,
          );
        }
      },
    ),
    { numRuns: 2000 },
  );
});

async function spoolEntries(dir: string): Promise<string[]> {
  const names: string[] = [];
  try {
    for await (const entry of Deno.readDir(dir)) names.push(entry.name);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  return names;
}

Deno.test("streamOutput: a spooled output decodes to the text streamLines returns, for any bytes in any reads, CRLF on a read edge, invalid UTF-8, an LF before a cut-off sequence and abort included", async () => {
  const root = await Deno.makeTempDir({ prefix: "swamp-spool-property-" });
  const dir = join(root, "spool");
  try {
    const byte = fc.oneof(
      fc.constantFrom(
        0x0a,
        0x0d,
        0x61,
        0xc3,
        0xa9,
        0xe2,
        0x82,
        0xac,
        0xf0,
        0x9f,
        0x98,
        0x80,
        0xef,
        0xbb,
        0xbf,
        0xff,
        0xed,
        0xa0,
      ),
      fc.integer({ min: 0, max: 255 }),
    );
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.array(byte, { maxLength: 12 }).map((bytes) =>
            Uint8Array.from(bytes)
          ),
          { maxLength: 10 },
        ),
        fc.boolean(),
        fc.boolean(),
        fc.option(fc.nat({ max: 10 }), { nil: undefined }),
        fc.nat({ max: 8 }),
        fc.integer({ min: 1, max: 9 }),
        fc.constantFrom<typeof Deno.build.os>("linux", "windows"),
        async (
          pieces,
          normalizeCrlf,
          withOnLine,
          abortAt,
          pastBytes,
          units,
          os,
        ) => {
          const run = async (spooled: boolean) => {
            const controller = new AbortController();
            const abort = abortAt === undefined
              ? undefined
              : { at: Math.min(abortAt, pieces.length), controller };
            const seen: string[] = [];
            const output = await streamOutput(
              pulledStream(pieces, abort),
              withOnLine ? (line) => seen.push(line) : undefined,
              abort ? controller.signal : undefined,
              {
                normalizeCrlf,
                spool: spooled ? { dir, pastBytes, os } : undefined,
              },
            );
            return { output, seen };
          };
          const plain = await run(false);
          const spooled = await run(true);
          assertEquals(spooled.seen, plain.seen);
          const text = plain.output as string;
          if (typeof spooled.output === "string") {
            assertEquals(spooled.output, text);
            return;
          }
          const spool = spooled.output;
          try {
            assertEquals(spool.units, text.length);
            assertEquals(readLongText(spool), text);
            const slices = [...spool.textSlices(units)];
            assertEquals(slices.join(""), text);
            for (const slice of slices) {
              assert(slice.length > 0 && slice.length <= Math.max(2, units));
              // decoded UTF-8 holds no lone surrogate, so a high one ending a
              // slice would be a split pair
              const last = slice.charCodeAt(slice.length - 1);
              assert(last < 0xd800 || last > 0xdbff, "a slice split a pair");
            }
          } finally {
            await spool[Symbol.asyncDispose]();
          }
          assertEquals(await spoolEntries(dir), []);
        },
      ),
      { numRuns: 1500 },
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
